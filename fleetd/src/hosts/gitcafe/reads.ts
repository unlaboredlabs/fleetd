import { prUrl, pathOf } from "../../shared/git_host.ts";
import type { HostApi } from "../../hub/train/host_api.ts";
import { HostError, type GitHostSource, type HostAct, type LandedCommit, type MergedPr } from "../../hub/metrics/source.ts";
import type { PrsGitHub } from "../../hub/prs/github.ts";
import type { GhPull, Read } from "../../hub/prs/shapes.ts";
import { type Api, type Row, bool, cursor, date, ensure, key, name, nullable, number, oid, one, pr, query, root, row, rows } from "./api.ts";
import { commits, pullFiles, resolve } from "./code.ts";
import { actor, detail, details, reviews } from "./pulls.ts";

async function read<T>(fn: () => Promise<T>): Promise<Read<T>> {
  try {
    return { value: await fn() };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

export function pages(api: Api, host: HostApi): Pick<PrsGitHub, "page" | "detail" | "files"> {
  async function summary(repo: string, p: Row): Promise<GhPull> {
    const head = oid(p.headOid);
    const state = one(p.state, "open", "closed", "merged");
    const checks = state === "open" ? await host.checkRuns(repo, head, name(p.targetBranch)) : [];
    return {
      number: number(p.number),
      title: name(p.title),
      state: state.toUpperCase(),
      isDraft: bool(p.draft),
      author: { login: actor(p.author).login },
      headRefName: name(p.sourceBranch),
      headRefOid: head,
      createdAt: date(p.createdAt),
      updatedAt: date(p.updatedAt),
      mergedAt: nullable(p.mergedAt),
      closedAt: p.closedAt === undefined ? undefined : nullable(p.closedAt),
      statusCheckRollup: checks.map((c) => ({
        __typename: "CheckRun",
        name: c.name,
        status: c.status.toUpperCase(),
        conclusion: c.conclusion?.toUpperCase(),
        detailsUrl: c.html_url,
      })),
    };
  }
  return {
    page: (repo, closed, after) =>
      read(async () => {
        const result = await api.get(
          query(root(repo) + "/pulls/", {
            states: JSON.stringify(closed ? ["closed", "merged"] : ["open"]),
            sort: "newest",
            limit: "50",
            ...(after && { after }),
          }),
        );
        const pulls = [];
        for (const p of rows(result.items)) pulls.push(await summary(repo, p));
        return { pulls, next: cursor(result) };
      }),
    detail: (repo, n) =>
      read(async () => {
        const { pull, raw } = await detail(api, repo, n);
        return {
          pull: await summary(repo, raw),
          body: pull.body ?? "",
          baseRefName: pull.base.ref,
          additions: pull.additions ?? 0,
          deletions: pull.deletions ?? 0,
          changedFiles: raw.changedFiles === null ? 0 : number(raw.changedFiles, 0),
          mergeCommit: pull.merge_commit_sha ? { oid: pull.merge_commit_sha } : null,
          reviews: (await reviews(api, repo, n)).map((r) => ({
            author: { login: r.login },
            submittedAt: r.at,
            body: r.body,
            commit: { oid: r.sha },
            state: r.dismissed ? "DISMISSED" : { approve: "APPROVED", request_changes: "CHANGES_REQUESTED", comment: "COMMENTED" }[r.verdict],
          })),
        };
      }),
    files: (repo, n, head, page) => read(() => pullFiles(api, repo, n, head, page)),
  };
}

async function metric<T>(fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (e) {
    throw new HostError((e as Error).message);
  }
}
export function metrics(api: Api, host: HostApi): GitHostSource {
  return {
    signedIn: () => metric(async () => name((await api.get("/api/auth/principal")).handle)),
    repoInfo: (repo) =>
      metric(async () => {
        const r = await api.get(root(repo.path) + "/");
        const parent = r.parent === null ? undefined : row(r.parent);
        return { defaultBranch: name(r.defaultBranch), upstream: parent && `${name(parent.owner)}/${name(parent.repo)}` };
      }),
    mergedSince: (repo, since, after) =>
      metric(async () => {
        ensure(!after, "unexpected metrics cursor");
        const pulls: MergedPr[] = [];
        const base = await host.defaultBranch(repo.path);
        for await (const d of details(api, repo.path, "merged")) {
          const updatedMs = Date.parse(d.updated);
          if (updatedMs < since) continue;
          const p = d.pull;
          const source = p.head.repo?.full_name;
          const author = actor(d.raw.author);
          const defaultBranch = source && source !== key(repo.path) ? await host.defaultBranch(source) : base;
          pulls.push({
            number: p.number,
            title: p.title,
            url: prUrl(key(repo.path), p.number),
            base: p.base.ref,
            head: p.head.ref,
            headRepo: source && pathOf(source),
            headIsDefault: p.head.ref === defaultBranch,
            author: author.bot === undefined ? "unknown" : author.bot ? "bot" : "human",
            mergedBy: d.raw.mergedByViaInstallationId ? "bot" : "unknown",
            updatedMs,
            mergedMs: Date.parse(p.merged_at!),
            createdMs: Date.parse(p.created_at!),
            mergeSha: p.merge_commit_sha!,
            additions: p.additions,
            deletions: p.deletions,
            batchMembers: [],
          });
        }
        return { pulls: pulls.sort((a, b) => b.updatedMs - a.updatedMs) };
      }),
    defaultCommits: (repo, branch, since, stopAt) =>
      metric(async () => {
        const result: LandedCommit[] = [];
        const tip = await resolve(api, repo.path, branch);
        for await (const c of commits(api, repo.path, tip.sha)) {
          if (c.sha === stopAt) break;
          if (!stopAt && c.at * 1000 < since) continue;
          result.push({ sha: c.sha, firstParent: c.parents[0], title: c.subject, atMs: c.at * 1000, bot: c.bot });
        }
        return result;
      }),
    prsOfCommit: (repo, sha) => metric(async () => (await host.mergedPullsOf(repo.path, sha)).map((p) => p.number)),
    acts: () => ({
      actsSince: (repo, since) =>
        metric(async () => {
          const acts: HostAct[] = [];
          for await (const { pull } of details(api, repo, "all")) {
            const prNumber = pull.number;
            const head = pull.head.ref;
            for (const r of await reviews(api, repo, prNumber)) {
              const atMs = Date.parse(r.at);
              if (atMs >= since)
                acts.push({
                  kind: "review",
                  id: r.id,
                  login: r.login,
                  bot: r.bot ?? true,
                  prNumber,
                  atMs,
                  head,
                  lines: (pull.additions ?? 0) + (pull.deletions ?? 0),
                });
            }
            for (const c of await api.items(pr(repo, prNumber) + "/comments/")) {
              const atMs = Date.parse(date(c.createdAt));
              const a = actor(c.author);
              if (atMs >= since) acts.push({ kind: "comment", id: name(c.id), login: a.login, bot: a.bot ?? true, prNumber, atMs, head });
            }
          }
          return acts;
        }),
    }),
  };
}

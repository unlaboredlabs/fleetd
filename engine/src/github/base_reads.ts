// A base branch and what landed on it, as GitHub tells the team's App: how the landing scanner
// (../tasks/work/landings.ts) reads a repo that only bots on fleetd's own computers work in, where no machine has a
// checkout to ask git in. A pass over a base that hasn't moved is one conditional read, which GitHub answers 304 and
// doesn't count; one that moved adds a comparison, and a read of each commit that landed, for its files.
import type { Commit } from "fleetd/hub/work/landing_rules";
import { nameOf, ownerOf } from "fleetd/shared/git_host";
import type { Service } from "../area.ts";
import { type Deps, reposToken } from "./app.ts";
import { GithubError } from "./client.ts";
import { DEPS } from "./deps.ts";
import { repoClient } from "./index.ts";
import type { At } from "./login.ts";

/** The `last` of a base never read yet: git's own id for no commit. */
export const NO_COMMIT = "0".repeat(40);
/** Commits asked for at once: GitHub's most. */
const PAGE = 100;

export type BaseReads = {
  /** The commit the branch is at; undefined where the repo has no such branch, or no commit yet. */
  tip(base: string): Promise<string | undefined>;
  /**
   * The first-parent commits `head` has and `last` doesn't, oldest first, and whether the branch was rewritten since
   * `last`, when none is older than `sinceMs`. When GitHub no longer has `last`, or it is `NO_COMMIT`: all since
   * `sinceMs`. Every page is read, or it throws: a page left out could hold a landing nobody would hear of.
   */
  since(last: string, head: string, sinceMs: number): Promise<{ commits: Commit[]; rewritten: boolean }>;
  /** The files the commit changed against its first parent, a renamed one under both names. */
  paths(sha: string): Promise<string[]>;
};

type Listed = {
  sha: string;
  parents?: { sha: string }[];
  commit: { message: string; author?: { email?: string; date?: string } | null; committer?: { date?: string } | null };
};
type Compared = { merge_base_commit?: { sha?: string }; total_commits?: number; commits?: Listed[] } | null;

const secs = (date: string | undefined) => Math.floor((Date.parse(date ?? "") || 0) / 1000);

/** The commit as `git show` words it: the subject is the message's first paragraph on one line, the body the rest. */
function commitOf(c: Listed): Commit {
  const [subject = "", ...body] = c.commit.message.replace(/\r\n/g, "\n").replace(/^\n+/, "").split(/\n[ \t]*\n/);
  return {
    sha: c.sha.toLowerCase(),
    atSecs: secs(c.commit.committer?.date),
    email: c.commit.author?.email ?? "",
    parents: (c.parents ?? []).map((p) => p.sha.toLowerCase()),
    authoredSecs: secs(c.commit.author?.date),
    subject: subject.split("\n").join(" ").trim(),
    body: body.join("\n\n"),
  };
}

/** From `head` back along first parents, as far as `listed` goes, oldest first. */
function firstParents(listed: Listed[], head: string): Commit[] {
  const by = new Map(listed.map((c) => [c.sha.toLowerCase(), c]));
  const line: Commit[] = [];
  for (let at = by.get(head); at; at = by.get(line.at(-1)!.parents[0] ?? "")) line.push(commitOf(at));
  return line.reverse();
}

/**
 * A repo's base as the team's App reads it; undefined when none of the team's installations reaches the repo, which
 * GitHub not answering never reads as: that is thrown, as GitHub's refusal of a token is. Never in a transaction.
 */
export async function appBase(service: Service, team: string, repo: string, deps: Deps = DEPS): Promise<BaseReads | undefined> {
  if (!deps.app) return undefined;
  const got = await reposToken(deps, service, team, [repo]);
  if (!got) throw new GithubError("GitHub gave fleetd no token");
  if ("token" in got) return baseReads(repoClient(service, team, repo, got.token, deps), repo);
  if (got.unreached) return undefined;
  throw new GithubError(got.refused, 403);
}

export function baseReads({ github, auth }: At, repo: string): BaseReads {
  const root = `/repos/${encodeURIComponent(ownerOf(repo))}/${encodeURIComponent(nameOf(repo))}`;
  const get = (path: string) => github.rest("GET", `${root}${path}`, { auth, reads: true });
  return {
    async tip(base) {
      try {
        const ref = (await get(`/git/ref/heads/${encodeURIComponent(base)}`)) as { object?: { sha?: unknown } } | null;
        if (typeof ref?.object?.sha !== "string") throw new GithubError("GitHub's answer for a branch had no commit");
        return ref.object.sha.toLowerCase();
      } catch (error) {
        // 404: no such branch. 409: a repo with no commit yet.
        if (error instanceof GithubError && (error.status === 404 || error.status === 409)) return undefined;
        throw error;
      }
    },
    async since(last, head, sinceMs) {
      const page = async (n: number) => (await get(`/compare/${last}...${head}?per_page=${PAGE}&page=${n}`)) as Compared;
      const listed = async () => {
        const commits: Listed[] = [];
        for (let n = 1; commits.length === (n - 1) * PAGE; n++) {
          const more = await get(`/commits?sha=${head}&since=${encodeURIComponent(new Date(sinceMs).toISOString())}&per_page=${PAGE}&page=${n}`);
          if (!Array.isArray(more)) throw new GithubError("GitHub's list of commits had none");
          commits.push(...(more as Listed[]));
        }
        return { commits: firstParents(commits, head), rewritten: true };
      };
      if (last === NO_COMMIT) return await listed();
      let first: Compared;
      try {
        first = await page(1);
      } catch (error) {
        if (!(error instanceof GithubError && error.status === 404)) throw error;
        return await listed();
      }
      if (!Array.isArray(first?.commits)) throw new GithubError("GitHub's comparison had no commits");
      const commits = [...first.commits];
      const total = first.total_commits ?? 0;
      for (let n = 2; n <= Math.ceil(total / PAGE); n++) commits.push(...((await page(n))?.commits ?? []));
      if (commits.length < total) throw new GithubError(`GitHub's comparison had ${commits.length} of its ${total} commits`);
      const rewritten = first.merge_base_commit?.sha?.toLowerCase() !== last.toLowerCase();
      // After a rewrite, nothing older than the watch is new.
      return { commits: firstParents(commits, head).filter((c) => !rewritten || c.atSecs >= Math.floor(sinceMs / 1000)), rewritten };
    },
    async paths(sha) {
      const commit = (await get(`/commits/${sha}`)) as { files?: { filename: string; previous_filename?: string }[] } | null;
      return (commit?.files ?? []).flatMap((f) => (f.previous_filename === undefined ? [f.filename] : [f.previous_filename, f.filename]));
    },
  };
}

// A base branch and what landed on it, as GitHub tells the team's App: how the landing scanner
// (../tasks/work/landings.ts) reads a repo that only bots on fleetd's own computers work in, where no machine has a
// checkout to ask git in. A pass over a base that hasn't moved is one conditional read, which GitHub answers 304 and
// doesn't count; one that moved adds a comparison, and a read of each commit that landed, for its files.
import type { Commit } from "fleetd/hub/work/landing_rules";
import { nameOf, ownerOf } from "fleetd/shared/git_host";
import type { Service } from "../area.ts";
import { type Deps, reposTokenOrLimit } from "./app.ts";
import { GithubError, rateLimitedUntil, unanswered } from "./client.ts";
import { DEPS } from "./deps.ts";
import { repoClient } from "./index.ts";
import type { At } from "./login.ts";

/** The `last` of a base never read yet: git's own id for no commit. */
export const NO_COMMIT = "0".repeat(40);
/** Commits asked for at once: GitHub's most. */
const PAGE = 100;
/** Pages of a branch's history of pushes read at most, to find where it was at a time. */
const PUSH_PAGES = 10;

export type BaseReads = {
  /** The commit the branch is at; undefined where the repo has no such branch, null where it has no commit yet. */
  tip(base: string): Promise<string | undefined | null>;
  /**
   * The first-parent commits `head`, the tip of `base`, has and `last` doesn't, oldest first, and whether the branch
   * was rewritten since `last`, when none is older than `sinceMs`. Every page is read, or it throws: a page left out
   * could hold a landing nobody would hear of. When GitHub no longer has `last`, or it is `NO_COMMIT`: those since
   * where the branch was at `sinceMs`, by GitHub's own history of its pushes. `unsure` when that doesn't say, or a
   * rewrite brought commits older than `sinceMs`: those are left out, though one may have been pushed since.
   */
  since(base: string, last: string, head: string, sinceMs: number): Promise<{ commits: Commit[]; rewritten: boolean; unsure: boolean }>;
  /** The files the commit changed against its first parent, a renamed one under both names. */
  paths(sha: string): Promise<string[]>;
  /** GitHub's own history of the branch's pushes, newest first, read once; undefined when GitHub won't say. */
  pushes(base: string): Promise<Push[] | undefined>;
};

type Listed = {
  sha: string;
  parents?: { sha: string }[];
  commit: { message: string; author?: { email?: string; date?: string } | null; committer?: { date?: string } | null };
};
/** One push to a branch, as GitHub's history of them has it. */
export type Push = { before: string; after: string; timestamp: string };
type Compared = { merge_base_commit?: { sha?: string }; total_commits?: number; commits?: Listed[] } | null;

const secsOf = (ms: number) => Math.floor(ms / 1000);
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
 * GitHub not answering never reads as: that is thrown, as GitHub's refusal of a token and its rate limit are. Never in a transaction.
 */
export async function appBase(service: Service, team: string, repo: string, deps: Deps = DEPS): Promise<BaseReads | undefined> {
  if (!deps.app) return undefined;
  const got = await reposTokenOrLimit(deps, service, team, [repo]);
  if (!got) throw new GithubError("GitHub gave fleetd no token");
  if ("token" in got) return baseReads(repoClient(service, team, repo, got.token, deps), repo);
  if (got.unreached) return undefined;
  throw new GithubError(got.refused, 403);
}

/**
 * The commit a base was at, at `ms`: where the last push before then left it, by the history of its pushes, newest
 * first. Not `sure` when that begins later: it is where its oldest push found the base, and one may have come before.
 */
export function tipIn(pushes: Push[], ms: number): { tip: string; sure: boolean } | undefined {
  const before = pushes.find((p) => secs(p.timestamp) < secsOf(ms));
  const tip = (before ? before.after : pushes.at(-1)?.before)?.toLowerCase();
  return tip === undefined || tip === NO_COMMIT ? undefined : { tip, sure: before !== undefined };
}

export function baseReads({ github, auth }: At, repo: string): BaseReads {
  const root = `/repos/${encodeURIComponent(ownerOf(repo))}/${encodeURIComponent(nameOf(repo))}`;
  const get = (path: string) => github.rest("GET", `${root}${path}`, { auth, reads: true });
  /** The first-parent commits `head` has and `from` doesn't, `older` when a rewrite left some out; undefined when GitHub no longer has `from`. */
  const compared = async (from: string, head: string, sinceMs: number) => {
    const page = async (n: number) => (await get(`/compare/${from}...${head}?per_page=${PAGE}&page=${n}`)) as Compared;
    let first: Compared;
    try {
      first = await page(1);
    } catch (error) {
      if (error instanceof GithubError && error.status === 404) return undefined;
      throw error;
    }
    if (!Array.isArray(first?.commits)) throw new GithubError("GitHub's comparison had no commits");
    const listed = [...first.commits];
    const total = first.total_commits ?? 0;
    for (let n = 2; n <= Math.ceil(total / PAGE); n++) listed.push(...((await page(n))?.commits ?? []));
    if (listed.length < total) throw new GithubError(`GitHub's comparison had ${listed.length} of its ${total} commits`);
    const rewritten = first.merge_base_commit?.sha?.toLowerCase() !== from.toLowerCase();
    const line = firstParents(listed, head);
    // After a rewrite, nothing older than the watch is new.
    const commits = line.filter((c) => !rewritten || c.atSecs >= secsOf(sinceMs));
    return { commits, rewritten, older: commits.length < line.length };
  };
  /** The first-parent commits up to `head` as far back as each is dated since. */
  const dated = async (head: string, sinceMs: number) => {
    const commits: Listed[] = [];
    for (let n = 1; commits.length === (n - 1) * PAGE; n++) {
      const more = await get(`/commits?sha=${head}&since=${encodeURIComponent(new Date(sinceMs).toISOString())}&per_page=${PAGE}&page=${n}`);
      if (!Array.isArray(more)) throw new GithubError("GitHub's list of commits had none");
      commits.push(...(more as Listed[]));
    }
    return firstParents(commits, head);
  };
  const histories = new Map<string, Push[] | undefined>();
  const pushesOf = async (base: string): Promise<Push[] | undefined> => {
    if (histories.has(base)) return histories.get(base);
    let pushes: Push[] | undefined;
    try {
      pushes = (await github.pages(`${root}/activity?ref=${encodeURIComponent(`refs/heads/${base}`)}`, { auth }, undefined, PUSH_PAGES)) as Push[];
    } catch (error) {
      // Not answered now: asked again at the next pass. Refused, or answered with no history: it won't say.
      if (unanswered(error) || rateLimitedUntil(error) !== undefined) throw error;
    }
    histories.set(base, pushes);
    return pushes;
  };
  return {
    pushes: pushesOf,
    async tip(base) {
      try {
        const ref = (await get(`/git/ref/heads/${encodeURIComponent(base)}`)) as { object?: { sha?: unknown } } | null;
        if (typeof ref?.object?.sha !== "string") throw new GithubError("GitHub's answer for a branch had no commit");
        return ref.object.sha.toLowerCase();
      } catch (error) {
        // 404: no such branch. 409: a repo with no commit yet.
        if (error instanceof GithubError && error.status === 404) return undefined;
        if (error instanceof GithubError && error.status === 409) return null;
        throw error;
      }
    },
    async since(base, last, head, sinceMs) {
      const line = last === NO_COMMIT ? undefined : await compared(last, head, sinceMs);
      if (line) return { commits: line.commits, rewritten: line.rewritten, unsure: line.older };
      // A base never read has no old line whose commits a rewrite could have brought back.
      const rewritten = last !== NO_COMMIT;
      const from = tipIn((await pushesOf(base)) ?? [], sinceMs);
      const since = from && (await compared(from.tip, head, sinceMs));
      if (since && from.sure) return { commits: since.commits, rewritten, unsure: since.older };
      // What the history has, after what is dated since up to where it begins.
      if (since && !since.rewritten) return { commits: [...(await dated(from.tip, sinceMs)), ...since.commits], rewritten, unsure: true };
      return { commits: await dated(head, sinceMs), rewritten, unsure: true };
    },
    async paths(sha) {
      const commit = (await get(`/commits/${sha}`)) as { files?: { filename: string; previous_filename?: string }[] } | null;
      return (commit?.files ?? []).flatMap((f) => (f.previous_filename === undefined ? [f.filename] : [f.previous_filename, f.filename]));
    },
  };
}

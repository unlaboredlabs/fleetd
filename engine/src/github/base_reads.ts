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
/** Commits runs of pushes begin at that are looked at most, the newest, when a branch was rewritten that often: before them, dates decide. */
const RUNS = 10;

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
export type Push = { before: string; after: string; timestamp: string; activity_type?: string };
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

/** The line of first parents a base's head has, as git on a machine or GitHub reads it. */
export type Line<C> = {
  /** Its commits that `sha` hasn't, oldest first, and whether the head still has `sha`; undefined when `sha` is gone. */
  after(sha: string): Promise<{ commits: C[]; on: boolean } | undefined>;
  /** Its commits up to `sha`, or the head, as far back as each is dated since the time asked for, oldest first. */
  dated(sha?: string): Promise<C[]>;
};

/**
 * What landed on a base since `sinceMs`, oldest first, by the history of its pushes, newest first. What the head has
 * after a commit the base was at since then landed since, however old it is. That holds from where the last push before
 * then left the base, else from where a run of pushes in the history begins: at its oldest, and after a forced push, a
 * creation of the branch or a gap. Below that a commit's date decides, and it is `unsure` when one may be left out.
 */
export async function landedSince<C extends { sha: string; atSecs: number }>(pushes: Push[], sinceMs: number, line: Line<C>): Promise<{ commits: C[]; unsure: boolean }> {
  const from = secsOf(sinceMs);
  const before = pushes.findIndex((p) => secs(p.timestamp) < from);
  const tip = before < 0 ? NO_COMMIT : pushes[before]!.after.toLowerCase();
  const all = tip === NO_COMMIT ? undefined : await line.after(tip);
  if (all && (all.on || all.commits.every((c) => c.atSecs >= from))) return { commits: all.commits, unsure: false };
  const starts: string[] = [];
  let at = tip;
  for (const push of pushes.slice(0, before < 0 ? undefined : before).reverse()) {
    const [was, is] = [push.before.toLowerCase(), push.after.toLowerCase()];
    if (was === NO_COMMIT || push.activity_type === "force_push") starts.push(is);
    else if (was !== at) starts.push(was);
    at = is;
  }
  // The lowest of them the head still has.
  let run: { start: string; commits: C[] } | undefined;
  for (const start of [...new Set(starts.reverse())].slice(0, RUNS)) {
    if (start === NO_COMMIT || start === run?.start || run?.commits.some((c) => c.sha === start)) continue;
    const after = await line.after(start);
    if (after?.on && after.commits.length >= (run?.commits.length ?? 0)) run = { start, commits: after.commits };
  }
  if (!all) return { commits: [...(await line.dated(run?.start)), ...(run?.commits ?? [])], unsure: true };
  const sure = new Set(run?.commits.map((c) => c.sha));
  const commits = all.commits.filter((c) => sure.has(c.sha) || c.atSecs >= from);
  return { commits, unsure: commits.length < all.commits.length };
}

export function baseReads({ github, auth }: At, repo: string): BaseReads {
  const root = `/repos/${encodeURIComponent(ownerOf(repo))}/${encodeURIComponent(nameOf(repo))}`;
  const get = (path: string) => github.rest("GET", `${root}${path}`, { auth, reads: true });
  /** The first-parent commits `head` has and `from` doesn't, and whether it has `from`; undefined when GitHub no longer does. */
  const compared = async (from: string, head: string) => {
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
    return { commits: firstParents(listed, head), on: first.merge_base_commit?.sha?.toLowerCase() === from.toLowerCase() };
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
      // An answer cut short has no list, and is none.
      if (!(error instanceof GithubError)) throw new GithubError(`GitHub's history of pushes wasn't read: ${(error as Error).message}`);
      // Not answered now: asked again at the next pass. Refused: it won't say.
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
      const line = last === NO_COMMIT ? undefined : await compared(last, head);
      if (line) {
        // After a rewrite, nothing older than the watch is new.
        const commits = line.commits.filter((c) => line.on || c.atSecs >= secsOf(sinceMs));
        return { commits, rewritten: !line.on, unsure: commits.length < line.commits.length };
      }
      const found = await landedSince((await pushesOf(base)) ?? [], sinceMs, { after: (sha) => compared(sha, head), dated: (sha = head) => dated(sha, sinceMs) });
      // A base never read has no old line whose commits a rewrite could have brought back.
      return { ...found, rewritten: last !== NO_COMMIT };
    },
    async paths(sha) {
      const commit = (await get(`/commits/${sha}`)) as { files?: { filename: string; previous_filename?: string }[] } | null;
      return (commit?.files ?? []).flatMap((f) => (f.previous_filename === undefined ? [f.filename] : [f.previous_filename, f.filename]));
    },
  };
}

// What landed on a base as GitHub's comparison and its list of commits give it, page by page: none is left out.
import { expect, test } from "bun:test";
import { baseReads, NO_COMMIT } from "../../src/github/base_reads.ts";
import { GithubError } from "../../src/github/client.ts";
import type { At } from "../../src/github/login.ts";

const sha = (n: number) => n.toString(16).padStart(40, "0");
const HEAD = 9_999_999;
const listed = (n: number, ...parents: number[]) => ({ sha: sha(n), parents: parents.map((p) => ({ sha: sha(p) })), commit: { message: `commit ${n}`, committer: { date: "2031-01-01T00:00:00Z" } } });
type Listed = ReturnType<typeof listed>;
const line = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => listed(from + i, from + i - 1));

/** A push to main at a second, from one commit to another. */
const pushed = (at: number, before: number, after: number) => ({ before: sha(before), after: sha(after), timestamp: new Date(at * 1000).toISOString() });

/**
 * GitHub with `commits` after commit 1, oldest first, at most 100 an answer. `gone`: it no longer has commit 1. `most`:
 * as many as it gives of them. `pushes`: its history of main, newest first; or what it answers when asked for it.
 */
function reads(commits: Listed[], { gone = false, most = commits.length, pushes = [] as ReturnType<typeof pushed>[] | GithubError } = {}) {
  const github = {
    async pages(_: string, __: unknown, ___: unknown, most: number) {
      if (pushes instanceof GithubError) throw pushes;
      return pushes.slice(0, most * 100);
    },
    async rest(_: string, path: string) {
      const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
      const slice = (all: Listed[]) => all.slice((page - 1) * 100, page * 100);
      if (!path.includes("/compare/")) return slice([...commits].reverse());
      if (gone) throw new GithubError("Not Found", 404);
      return { merge_base_commit: { sha: sha(1) }, total_commits: commits.length, commits: slice(commits.slice(0, most)) };
    },
  };
  return baseReads({ github, auth: {} } as unknown as At, "acme/shop");
}
const subjects = async (r: ReturnType<typeof reads>, last: string, head: number) => (await r.since("main", last, sha(head), 0)).commits.map((c) => c.subject);

test("a long comparison is read whole: pushes before a branch of thousands of commits are found, and the branch's own are none", async () => {
  for (const branch of [98, 99, 100, 5_000, 12_000]) {
    // 150 pushes to main (2 to 151), so that the last ones are past the first page, then a branch from there merged with a merge commit.
    const commits = [...line(2, 151), ...line(152, branch + 151), listed(HEAD, 151, branch + 151)];
    expect(await subjects(reads(commits), sha(1), HEAD)).toEqual([...line(2, 151).map((c) => c.commit.message), `commit ${HEAD}`]);
  }
});

test("a comparison GitHub cuts short is no answer, never fewer landings", async () => {
  await expect(reads(line(2, 501), { most: 250 }).since("main", sha(1), sha(501), 0)).rejects.toThrow("250 of its 500 commits");
});

test("where the base was when its watch began is read from GitHub's history of its pushes; a history that doesn't say makes the answer unsure", async () => {
  const all = line(2, 4);
  const since = async (pushes: Parameters<typeof reads>[1] extends { pushes?: infer P } | undefined ? P : never, last = NO_COMMIT, gone = false) => {
    const got = await reads(all, { pushes, gone }).since("main", last, sha(4), 50_000);
    return [got.commits.length, got.rewritten, got.unsure];
  };
  // The commit it was at is known by the push before the watch began.
  expect(await since([pushed(60, 1, 4), pushed(40, 0, 1)])).toEqual([3, false, false]);
  // A history that begins after the watch did: a push it leaves out may have come before its oldest.
  expect(await since([pushed(70, 3, 4), pushed(50, 1, 3)])).toEqual([3, false, true]);
  // No history, one that begins with the branch itself, one longer than is read, a refusal, and a commit there no more.
  expect(await since([])).toEqual([3, false, true]);
  expect(await since([pushed(60, 0, 4)])).toEqual([3, false, true]);
  expect(await since(Array.from({ length: 1_001 }, () => pushed(60, 1, 4)))).toEqual([3, false, true]);
  expect(await since(new GithubError("Forbidden", 403))).toEqual([3, false, true]);
  expect(await since([pushed(60, 1, 4)], sha(1), true)).toEqual([3, true, true]);
  // GitHub not answering, or its limit spent, is no answer: asked again at the next pass.
  await expect(since(new GithubError("Bad Gateway", 502))).rejects.toThrow("Bad Gateway");
  await expect(since(new GithubError("rate limit", 403, undefined, 1))).rejects.toThrow("rate limit");
});

test("a base whose last commit GitHub no longer has, or that was never read, is listed whole", async () => {
  for (const count of [99, 100, 101, 200, 350]) {
    const all = line(2, count + 1);
    const want = all.map((c) => c.commit.message);
    expect(await subjects(reads(all, { gone: true }), sha(1), count + 1)).toEqual(want);
    expect(await subjects(reads(all), NO_COMMIT, count + 1)).toEqual(want);
  }
});

test("a branch that isn't there and a repo with no commit yet are told apart", async () => {
  const tip = (status: number) =>
    baseReads({ github: { rest: async () => { throw new GithubError("no", status); } }, auth: {} } as unknown as At, "acme/shop").tip("main");
  expect(await tip(404)).toBeUndefined();
  expect(await tip(409)).toBeNull();
});

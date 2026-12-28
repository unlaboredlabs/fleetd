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

/** GitHub with `commits` after commit 1, oldest first, at most 100 an answer. `gone`: it no longer has commit 1. `most`: as many as it gives of them. */
function reads(commits: Listed[], { gone = false, most = commits.length } = {}) {
  const github = {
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
const subjects = async (r: ReturnType<typeof reads>, last: string, head: number) => (await r.since(last, sha(head), 0)).commits.map((c) => c.subject);

test("a long comparison is read whole: pushes before a branch of thousands of commits are found, and the branch's own are none", async () => {
  for (const branch of [98, 99, 100, 5_000, 12_000]) {
    // 150 pushes to main (2 to 151), so that the last ones are past the first page, then a branch from there merged with a merge commit.
    const commits = [...line(2, 151), ...line(152, branch + 151), listed(HEAD, 151, branch + 151)];
    expect(await subjects(reads(commits), sha(1), HEAD)).toEqual([...line(2, 151).map((c) => c.commit.message), `commit ${HEAD}`]);
  }
});

test("a comparison GitHub cuts short is no answer, never fewer landings", async () => {
  await expect(reads(line(2, 501), { most: 250 }).since(sha(1), sha(501), 0)).rejects.toThrow("250 of its 500 commits");
});

test("a base whose last commit GitHub no longer has, or that was never read, is listed whole", async () => {
  for (const count of [99, 100, 101, 200, 350]) {
    const all = line(2, count + 1);
    const want = all.map((c) => c.commit.message);
    expect(await subjects(reads(all, { gone: true }), sha(1), count + 1)).toEqual(want);
    expect(await subjects(reads(all), NO_COMMIT, count + 1)).toEqual(want);
  }
});

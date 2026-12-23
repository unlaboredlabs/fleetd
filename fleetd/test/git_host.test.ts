import { expect, test } from "bun:test";
import {
  cloneUrl, commitUrl, fileUrl, githubRepoOfKey, hostOf, nameOf, ownerOf, parsePrUrl, parseRepo, pathOf, prUrl, repoKeyOf, repoOfKey, runUrl,
} from "../src/shared/git_host.ts";

for (const [id, key, web] of [
  ["github", "github.com", "github.com"],
  ["gitcafe", "git.cafe", "git.cafe"],
  ["origin", "origin.cursor.com", "cursor.com/codebase"],
] as const) {
  test(`${id} repo names, keys, clone remotes and pages`, () => {
    const path = "Acme/Shop.UI";
    const repo = id === "github" ? path : `${key}/${path}`;
    const page = `https://${web}/${path}`;
    expect(hostOf(repo).id).toBe(id);
    expect(ownerOf(repo)).toBe("Acme");
    expect(nameOf(repo)).toBe("Shop.UI");
    expect(pathOf(repo)).toBe(path);
    expect(repoKeyOf(repo)).toBe(`${key}/${path}`);
    expect(repoOfKey(repoKeyOf(repo))).toBe(repo);
    expect(githubRepoOfKey(repoKeyOf(repo))).toBe(id === "github" ? repo : undefined);
    expect(cloneUrl(repo)).toBe(`https://${key}/${path}`);
    for (const input of [repo, page, cloneUrl(repo), `${cloneUrl(repo)}.git/`, `git@${key}:${path}.git`, `ssh://git@${key}/${path}`]) {
      expect(parseRepo(input)).toBe(repo);
    }
    expect(prUrl(repo, 42)).toBe(`${page}/pull/42`);
    expect(parsePrUrl(prUrl(repo, 42))).toEqual({ repo, number: 42 });
    expect(commitUrl(repo, "abc")).toBe(`${page}/commit/abc`);
    expect(runUrl(repo, 9)).toBe(id === "github" ? `${page}/actions/runs/9` : undefined);
    expect(fileUrl(repo, "abc", "a/b")).toBe(id === "origin" ? undefined : `${page}/blob/abc/a/b`);
  });
}

test("repo and PR parsing rejects ambiguous hosts and paths before normalization", () => {
  for (const s of [
    "github.com.evil.test/a/b", "user@github.com/a/b", "github.com@evil.test/a/b", "github.com:443/a/b",
    "Github.com/a/b", "GIT.cafe/a/b", "origin.Cursor.com/a/b", "github.com/a/b%2Fc", "github.com/a/..",
    "github.com/../b", "github.com/a/.", "github.com/a/b/extra", "github.com/git.cafe/b", "github.com/github.com/b",
    "github.com/origin.cursor.com/b", "github.com/a/b/../c", "git.cafe//a/b", "cursor.com/codebase/a/b/c",
  ]) {
    expect(repoOfKey(s)).toBeUndefined();
    expect(parseRepo(`https://${s}`)).toBeUndefined();
    expect(parsePrUrl(`https://${s}/pull/1`)).toBeUndefined();
  }
  for (const s of ["a/..", "git.cafe/b", "github.com/b", "origin.cursor.com/b", "git@github.com.evil:a/b", "user@github.com:a/b", "a/b/c"]) {
    expect(parseRepo(s)).toBeUndefined();
  }
  for (const n of ["0", "01", "-1", "2/files", "2?x", "2#x", "9007199254740993"]) {
    expect(parsePrUrl(`https://github.com/a/b/pull/${n}`)).toBeUndefined();
  }
  expect(parsePrUrl("https://origin.cursor.com/a/b/pull/1")).toBeUndefined();
});

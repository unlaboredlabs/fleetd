import { expect, test } from "bun:test";
import {
  changeLabel, changeRef, cloneUrl, commitUrl, fileUrl, githubPrLink, githubRemoteRepo, githubRepo, githubRepoOfKey, hostOf, nameOf, onePrUrl, ownerOf,
  ownNumber, parsePrUrl, parseRepo, pathOf, prLabel, prUrl, repoKeyOf, repoOfKey, repoToAdd, runUrl, webHostOf,
} from "../src/shared/git_host.ts";
import defs from "../../app/desktop/src/shared/contracts/schema/defs.json";
import { prKey } from "../src/hub/reviews/verdict_input.ts";
import { targetOf, targetUrl } from "../src/hub/tasks/ci_rules.ts";
import { parsePrUrl as trainPr } from "../src/hub/train/states.ts";
import { repoOf } from "../src/hub/projects/discover.ts";
import { repoKeyOf as remoteKey } from "../src/hub/work/repo_key.ts";
import { onGithub } from "../src/node/runner/gh_first.ts";
import { addSource } from "../src/cli/project.ts";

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
    for (const number of [42, ownNumber(42)]) {
      const url = prUrl(repo, number);
      expect(parsePrUrl(url)).toEqual({ repo, number });
      expect(url).toMatch(new RegExp(defs.$defs.GitPrUrl.pattern));
    }
    expect(commitUrl(repo, "abc")).toBe(`${page}/commit/abc`);
    expect(runUrl(repo, 9)).toBe(id === "github" ? `${page}/actions/runs/9` : undefined);
    expect(fileUrl(repo, "abc", "a/b")).toBe(id === "origin" ? undefined : `${page}/blob/abc/a/b`);
  });
}

test("Origin's pages are read at the address its site shows and at the one its API gives", () => {
  const repo = "origin.cursor.com/acme/shop";
  for (const web of ["cursor.com/origin", "cursor.com/codebase"]) {
    expect(parseRepo(`https://${web}/acme/shop`)).toBe(repo);
    expect(repoToAdd(`https://${web}/acme/shop/`)).toBe(repo);
    expect(parsePrUrl(`https://${web}/acme/shop/pull/7`)).toEqual({ repo, number: 7 });
    expect(webHostOf(`https://${web}/acme/shop/pull/7`)?.id).toBe("origin");
  }
  expect(prUrl(repo, 7)).toBe("https://cursor.com/codebase/acme/shop/pull/7");
  expect(parseRepo("https://cursor.com/originals/acme/shop")).toBeUndefined();
});

test("repo and PR parsing rejects ambiguous hosts and paths before normalization", () => {
  for (const s of [
    "github.com.evil.test/a/b", "user@github.com/a/b", "github.com@evil.test/a/b", "github.com:443/a/b",
    "Github.com/a/b", "GIT.cafe/a/b", "origin.Cursor.com/a/b", "github.com/a/b%2Fc", "github.com/a/..",
    "github.com/../b", "github.com/a/.", "github.com/a/b/extra", "github.com/git.cafe/b", "github.com/github.com/b",
    "github.com/origin.cursor.com/b", "github.com/a/b/../c", "git.cafe//a/b", "cursor.com/codebase/a/b/c", "cursor.com/origin/a/b/c",
  ]) {
    expect(repoOfKey(s)).toBeUndefined();
    expect(githubRemoteRepo(`https://${s}`)).toBeUndefined();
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

test("waits also accept PR pages on other hosts, while the GitHub readers stay scoped", () => {
  for (const repo of ["git.cafe/acme/shop", "origin.cursor.com/acme/shop"]) {
    for (const input of [repo, cloneUrl(repo), prUrl(repo, 7), `git@${repo.replace("/", ":")}.git`]) {
      expect(githubRepo(input)).toBeUndefined();
      expect(addSource(input)).toEqual(input === prUrl(repo, 7) ? undefined : { github: repo });
      expect(targetOf(input)).toEqual(input === prUrl(repo, 7) ? { kind: "pr", repo, number: 7 } : undefined);
      expect(trainPr(input)).toBeUndefined();
      expect(githubPrLink(input)).toBeUndefined();
    }
  }
  const link = "https://github.com/Acme/Shop/pull/42";
  expect(trainPr(link)).toEqual({ repo: "Acme/Shop", number: 42 });
  expect(trainPr(`${link}/files`)).toBeUndefined();
  expect(githubPrLink(`${link}#issuecomment-2`)).toEqual(trainPr(link));
  expect(targetUrl(targetOf(`${link}/files`)!)).toBe(link);
  expect(addSource("https://github.com/Acme/Shop/tree/main")).toEqual({ github: "Acme/Shop" });
  expect(githubRepo("git@github.com:Acme/Shop.git")).toBe("Acme/Shop");
  expect(githubRepo("Acme/Shop.UI")).toBeUndefined();
});

test("a node only looks up a kept token for an explicit GitHub remote", () => {
  for (const url of ["https://github.com/a/b", "git@github.com:a/b.git", "ssh://git@github.com/a/b.git"]) {
    expect(githubRemoteRepo(url)).toBe("a/b");
  }
  for (const url of ["a/b", "https://notgithub.com/a/b", "https://git.cafe/a/b", "git@origin.cursor.com:a/b.git", "https://example.com/@github.com/a/b"]) {
    expect(githubRemoteRepo(url)).toBeUndefined();
  }
});

test("GitHub discovery accepts an HTTPS username without relaxing token or PR parsing", () => {
  const url = "https://alice@github.com/acme/shop.git";
  expect(addSource(url)).toEqual({ github: "acme/shop" });
  expect(repoOf(url)).toBe("acme/shop");
  expect(onGithub(url)).toBe(true);
  expect(githubRemoteRepo(url)).toBeUndefined();
  expect(parsePrUrl("https://alice@github.com/acme/shop/pull/42")).toBeUndefined();
  for (const host of ["alice@github.com.evil.test", "alice@github.com:443", "alice:pw@github.com", "evil.test/@github.com", "alice@@github.com"]) {
    const remote = `https://${host}/acme/shop.git`;
    expect(githubRepo(remote)).toBeUndefined();
    expect(onGithub(remote)).toBe(false);
  }
});

for (const [remote, key] of [
  ["git.cafe:theo/t3code", "git.cafe/theo/t3code"],
  ["https://origin.cursor.com/git/acme/rocket", "origin.cursor.com/acme/rocket"],
  ["https://origin.cursor.com/git/rocket", "origin.cursor.com/git/rocket"],
] as const) {
  test(`${remote} and the canonical HTTPS clone share a readable repo key`, () => {
    for (const url of [remote, `${remote}.git`, `https://${key}.git`]) {
      expect(parseRepo(url)).toBe(key);
      expect(remoteKey(url)).toBe(key);
      expect(repoOfKey(remoteKey(url)!)).toBe(key);
      expect(addSource(url)).toEqual({ github: key });
      expect(repoOf(url)).toBe(key);
    }
  });
}

test("a change without a pull request has its own number, address and label", () => {
  const n = ownNumber(12);
  const url = prUrl("Acme/Shop", n);
  expect(url).toBe("fleetd://github.com/Acme/Shop/pull/1000000012");
  expect(parsePrUrl(url)).toEqual({ repo: "Acme/Shop", number: n });
  expect(targetOf(url)).toEqual({ kind: "pr", repo: "Acme/Shop", number: n });
  expect([changeLabel(n), prLabel(url), changeLabel(12), prLabel(prUrl("Acme/Shop", 12))]).toEqual(["C12", "C12", "#12", "PR #12"]);
  // One key however it is written, the one stored rows are found by, and it reads back as the same change.
  expect(prKey(url)).toBe("github.com/acme/shop/pull/1000000012");
  expect(onePrUrl(`https://${prKey(url)}`)).toBe(url.toLowerCase());
  // A pull request's address is never fleetd's, and fleetd's never another host's.
  for (const bad of ["fleetd://github.com/acme/shop/pull/12", "fleetd://evil.test/acme/shop/pull/1000000012", "fleetd://github.com/acme/pull/1000000012"]) {
    expect(parsePrUrl(bad)).toBeUndefined();
    expect(bad).not.toMatch(new RegExp(defs.$defs.GitPrUrl.pattern));
  }
});

test("review keys preserve an owner or repo named pulls", () => {
  for (const repo of ["acme/pulls", "pulls/123"]) {
    const url = prUrl(repo, ownNumber(12));
    expect(prKey(url)).toBe(`github.com/${repo}/pull/1000000012`);
    expect(prKey(`https://github.com/${repo}/pulls/12/`)).toBe(prKey(prUrl(repo, 12)));
  }
});

test("a change address can have pull/123 as its repo", () => {
  const repo = "pull/123";
  for (const number of [12, ownNumber(12)]) {
    expect(changeRef(prUrl(repo, number), [repo])).toEqual({ repo, number });
  }
});

test("a change is named by its label, its repo said where a bot has several", () => {
  const one = ["acme/shop"];
  const two = ["acme/shop", "git.cafe/acme/api"];
  expect(changeRef("C12", one)).toEqual({ repo: "acme/shop", number: ownNumber(12) });
  expect(changeRef("#12", one)).toEqual({ repo: "acme/shop", number: 12 });
  expect(changeRef("C12", two)).toBeUndefined();
  for (const text of ["acme/shop C12", "Acme/Shop c12", prUrl("acme/shop", ownNumber(12))]) {
    expect(changeRef(text, two)).toEqual({ repo: "acme/shop", number: ownNumber(12) });
  }
  expect(changeRef("acme/shop#12", two)).toEqual({ repo: "acme/shop", number: 12 });
  expect(changeRef("git.cafe/acme/api #3", two)).toEqual({ repo: "git.cafe/acme/api", number: 3 });
  for (const text of ["other/repo C12", "acme/shopC12", prUrl("other/repo", 12), prUrl("other/repo", ownNumber(12)), "C0", "C", "12", "fix C12 now"]) expect(changeRef(text, two)).toBeUndefined();
});

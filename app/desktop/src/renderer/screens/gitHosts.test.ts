import { expect, test } from "vitest";
import { linkedRepo } from "../../shared/gitHost";
import { prOfUrl } from "./activity/model";
import { prLinks } from "./chat/format";
import { prOf } from "./checklist/model";
import { repoName } from "./factory/model";
import { discovery, repoSuggestions } from "./projects/discovery";
import { newBotHost, newBotMerges, newBotMergesWhat } from "./settings/whoMergesModel";
import { typedRepo } from "./projects/create";
import { linkUrl } from "./projects/source";
import { reviewsWord } from "./prs/words";
import { addInput } from "./settings/repoModel";
import { panelRoute, parseHash, toHash } from "./shell/routes";
import { movingNow } from "./train/model";

const project = { machineId: "devbox", projectId: "shop" };

for (const [name, repo, web] of [
  ["GitHub", "acme/shop", "https://github.com/acme/shop"],
  ["GitCafe", "git.cafe/acme/shop", "https://git.cafe/acme/shop"],
  ["Origin", "origin.cursor.com/acme/shop", "https://cursor.com/codebase/acme/shop"],
] as const) {
  test(`${name} links open the same PR from chat, activity and checklists`, () => {
    const pr = { repo, number: 42 };
    const screen = panelRoute(project, { tab: "prs", pr });
    const hash = toHash(screen);
    expect(parseHash(hash)).toEqual(screen);
    const link = `${web}/pull/42/files#diff`;
    expect(prOfUrl(link)).toEqual(pr);
    expect(prOf(link)).toEqual(pr);
    expect(prLinks(`[see it](${link})`, (key) => toHash(panelRoute(project, { tab: "prs", pr: key })))).toBe(`[see it](${hash})`);
    expect(reviewsWord({ repo, review: { state: "approved", done: 0, needed: 0 } })?.text).toBe(`Approved on ${name}`);
  });

  test(`${name} repo names survive paste, drop and settings`, () => {
    expect(typedRepo(web)).toEqual({ repo: { kind: "clone", repo } });
    expect(typedRepo(repo)).toEqual({ repo: { kind: "clone", repo } });
    expect(linkedRepo(web)).toBe(repo);
    expect(linkUrl(web)).toBe(web);
    expect(addInput(project, repo, "shop")).toEqual({ ...project, url: repo, name: "shop" });
    expect(repoName(name === "GitHub" ? "github.com/acme/shop" : repo)).toBe(name === "GitHub" ? repo : `acme/shop on ${name}`);
  });

  test(`New Bot keeps ${name} for a checkout selected from the machine list`, () => {
    const remote = name === "GitHub" ? "github.com/acme/shop" : repo;
    const d = discovery({
      machines: [{ machineId: "devbox", online: true, repos: [{ name: "shop", path: "/work/shop", remote }] }],
      github: { owners: [], repos: [] },
    }, (id) => id);
    const picks = repoSuggestions("shop", d, undefined, [], 6);
    expect(picks).toMatchObject([{ kind: "folder", path: "/work/shop", machineId: "devbox", repo }]);
    expect(newBotMergesWhat(newBotHost(picks))).toContain(`you merge it, there or on ${name}.`);
    expect(newBotMerges(newBotHost(picks)).people).toContain(`on ${name} once`);
  });

  test(`${name} only groups simultaneous CI reads when it can test a batch`, () => {
    const changes = [41, 42].map((prNumber) => ({
      projectRef: project, repo, prNumber, prUrl: `${web}/pull/${prNumber}`, branch: "topic", state: "ci" as const,
      changeId: `C${prNumber}`, workstreamId: "W1", createdAt: "", updatedAt: "", headSha: "a".repeat(40), reviews: [],
    }));
    expect(movingNow(changes, []).map((m) => m.moving.prs.length)).toEqual(name === "GitHub" ? [2] : [1, 1]);
  });
}

test("New Bot makes no host claim for a folder without a remote", () => {
  const host = newBotHost([{ kind: "folder", path: "/work/shop" }]);
  expect(newBotMergesWhat(host)).toContain("Off, the chat says when each is ready and you merge it.");
  expect(newBotMerges(host).people).toContain("You merge its pull requests once");
});

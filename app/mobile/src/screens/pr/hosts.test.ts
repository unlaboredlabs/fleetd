import { expect, test } from "vitest";
import { canMerge, cardFacts, githubOf } from "./model";

for (const [host, repo, url] of [
  ["GitHub", "acme/shop", "https://github.com/acme/shop/pull/42"],
  ["GitCafe", "git.cafe/acme/shop", "https://git.cafe/acme/shop/pull/42"],
  ["Origin", "origin.cursor.com/acme/shop", "https://cursor.com/codebase/acme/shop/pull/42"],
] as const) {
  test(`${host} stays on the chat card and the PR link while the page loads`, () => {
    expect(githubOf(undefined, repo, 42)).toBe(url);
    expect(githubOf({ url }, repo, 42)).toBe(url);
    const facts = cardFacts({
      repo, url, number: 42, title: "Pricing", author: {}, state: "open", createdAt: "", updatedAt: "",
      review: { state: "approved", done: 0, needed: 0 },
    });
    expect(facts.parts).toContainEqual({ text: `Approved on ${host}` });
  });
}

test("Merge is offered only on a PR that waits for the person reading it", () => {
  const pr = {
    repo: "acme/shop", url: "", number: 42, title: "Pricing", author: {}, state: "open", createdAt: "", updatedAt: "",
    review: { state: "approved", done: 1, needed: 1 },
    queue: { changeId: "X42", state: "ready", length: 1, heldFor: "person", canMerge: true },
  } as const;
  expect(cardFacts(pr)).toMatchObject({ merge: true });
  expect(cardFacts(pr).parts[0]).toEqual({ text: "yours to merge" });
  const { canMerge: _, ...queue } = pr.queue;
  expect(cardFacts({ ...pr, queue }).merge).toBeUndefined();
  expect(canMerge({ ...pr, state: "merged" })).toBe(false);
  expect(canMerge(undefined)).toBe(false);
});

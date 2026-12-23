import { expect, test } from "vitest";
import { cardFacts, githubOf } from "./model";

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

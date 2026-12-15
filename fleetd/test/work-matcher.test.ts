import { expect, test } from "bun:test";
import { type Match, matches, readWork, type Scope, Strength, type Work } from "../src/hub/work/matcher.ts";

const scope = (): Scope => ({ repo: "git@github.com:acme/shop.git", base: "main" });

function work(owner: string, path: string): Work {
  const item = readWork(owner, "", "", scope());
  item.paths.push(path);
  return item;
}

function one(intent: Work, path: string): Match | undefined {
  const found = matches(intent, [{ id: "C7", work: work("laptop", path), weakOnly: false }], scope());
  expect(found.length).toBeLessThanOrEqual(1);
  return found[0];
}

test("star runs cost no more than one star", () => {
  const name = "x".repeat(30);
  const file = `a/${name}`;
  const stars = `a/${"*".repeat(40)}q`;
  const dirs = `${Array(40).fill("**").join("/")}/q`;
  const deep = Array(40).fill(name).join("/");
  const mixed = `${Array(20).fill("*x**").join("/")}/q`;
  for (const [pattern, path] of [
    [stars, file],
    [dirs, deep],
    [mixed, deep],
  ] as const) {
    const intent = readWork("lead", "picker", `Touch ${pattern} only.`, scope());
    expect(intent.paths).toEqual([pattern]);
    expect(one(intent, path)).toBeUndefined();
  }
  expect(one(work("lead", `a/${"*".repeat(40)}x`), file)?.strength).toBe(Strength.Weak);
  expect(one(work("lead", `${Array(40).fill("**").join("/")}/x*`), deep)?.strength).toBe(Strength.Weak);
});

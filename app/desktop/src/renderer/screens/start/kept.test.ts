import { afterEach, expect, it } from "vitest";
import { forgetSkips, skipHere, skipHolds } from "./kept";

afterEach(forgetSkips);

it("lets an empty workspace move past Get started even when the browser couldn't save the skip", () => {
  const saved = false;
  const idle = true;
  skipHere("fernwood");
  expect(skipHolds("fernwood", saved, idle)).toBe(true);
  expect(skipHolds("other", saved, idle)).toBe(false);
  forgetSkips();
  expect(skipHolds("fernwood", true, idle)).toBe(false);
  expect(skipHolds("fernwood", true, false)).toBe(true);
});

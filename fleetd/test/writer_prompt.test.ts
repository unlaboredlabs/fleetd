// The writer's contract for a PR: one reviewable concern, larger work as a stack, and a description that proves it,
// scaled to the change, ending with an `Unsure:` line the train's reviewer gets and judges.
import { expect, test } from "bun:test";
import { UNSURE_MAX, unsureLine } from "../src/hub/reviews/rules.ts";


test("the `Unsure:` line is read from the description: its last one, labelled in any markdown, on one capped line", () => {
  expect(unsureLine("Adds search.\n\nUnsure: whether the index rebuild holds a write lock")).toBe("whether the index rebuild holds a write lock");
  expect(unsureLine("- **Unsure:** the retry   count\nmore")).toBe("the retry count");
  expect(unsureLine("**Unsure**: the cache key")).toBe("the cache key");
  expect(unsureLine("unsure: first\nUnsure: second")).toBe("second");
  expect(unsureLine('Unsure: the "quoted" part')).toBe("the 'quoted' part");
  expect([...unsureLine(`Unsure: ${"x ".repeat(UNSURE_MAX)}`)!].length).toBe(UNSURE_MAX);
  // None, or one that names no doubt: nothing to judge.
  for (const body of ["Adds search.", "Unsure: nothing", "Unsure: None.", "Unsure:", "", null, undefined]) expect(unsureLine(body)).toBeUndefined();
  // Not a label: a word in a sentence.
  expect(unsureLine("I was unsure: about it, mid-sentence")).toBeUndefined();
});


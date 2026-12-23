import { expect, test } from "vitest";
import { prOfUrl } from "./model";

test("the pulls route alias preserves the owner and repository", () => {
  for (const repo of ["acme/pulls", "pulls/shop"]) {
    for (const route of ["pull", "pulls"]) {
      expect(prOfUrl(`https://github.com/${repo}/${route}/42`)).toEqual({ repo, number: 42 });
    }
  }
});

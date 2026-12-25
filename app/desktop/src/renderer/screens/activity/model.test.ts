import { expect, test } from "vitest";
import type { HubEvent } from "../../../shared/contracts";
import { describe, prOfUrl } from "./model";

test("the pulls route alias preserves the owner and repository", () => {
  for (const repo of ["acme/pulls", "pulls/shop"]) {
    for (const route of ["pull", "pulls"]) {
      expect(prOfUrl(`https://github.com/${repo}/${route}/42`)).toEqual({ repo, number: 42 });
    }
  }
});

const OURS = { machineId: "m1", projectId: "shop" };
const event = (type: HubEvent["type"], more: Partial<HubEvent> = {}): HubEvent => ({ seq: 1, at: "2026-12-24T10:00:00.000Z", type, summary: "", ...OURS, ...more });

test("a merge names who pressed it, and none speaks of the merge train", () => {
  const data = { repo: "acme/shop", prNumber: 31, base: "main" };
  expect(describe(event("pr.merged", { data: { ...data, askedBy: { personId: "P1", name: "Dana" } } }))).toMatchObject({ text: "Merged #31 into main", detail: "for Dana" });
  expect(describe(event("pr.merged", { data }))?.detail).toBeUndefined();
  expect(describe(event("pr.merged_outside", { data }))?.text).toBe("#31 was merged on GitHub");
  expect(describe(event("change.refused", { data }))?.text).toBe("#31 wasn’t merged");
});

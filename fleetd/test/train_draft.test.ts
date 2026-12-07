// A PR queued on the train as a draft (states.ts `DRAFT`): it follows its pushes while a draft, moves on by itself
// once it is marked ready, and an enqueue of it again reads it from GitHub then, not what the train last saw. Orvo's
// #202 sat as "draft, waiting to be marked ready" at its first head after it was marked ready with green CI.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { DRAFT } from "../src/hub/train/states.ts";
import { writeFileSync } from "node:fs";
import { git, Kit } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
setDefaultTimeout(30_000);

/** A kit with PR 7 queued as a draft. */
async function queuedDraft(): Promise<Kit> {
  const k = new Kit();
  kits.push(k);
  k.pr(7, "fleetd/T7-pricing", { "pricing.md": "pricing\n" }, { draft: true });
  const queued = await k.enqueue(7);
  expect(queued.state).toBe("queued");
  expect(queued.lastError).toBe(DRAFT);
  return k;
}

/** A new commit on PR 7's branch, as its writer's push: its head. */
function push(k: Kit, text: string): string {
  git(k.clone, ["checkout", "-q", "fleetd/T7-pricing"]);
  writeFileSync(`${k.clone}/pricing.md`, text);
  git(k.clone, ["commit", "-q", "-am", `pricing: ${text.trim()}`]);
  git(k.clone, ["push", "-q", "origin", "fleetd/T7-pricing:fleetd/T7-pricing"]);
  return k.gh.headOf("fleetd/T7-pricing")!;
}

test("a queued draft follows its pushes, and once marked ready moves on by itself and merges", async () => {
  const k = await queuedDraft();
  const first = k.change(7).headSha;
  const head = push(k, "pricing v2\n");
  expect(head).not.toBe(first);
  await k.settle();
  expect(k.change(7)).toMatchObject({ state: "queued", lastError: DRAFT, headSha: head });
  k.gh.pulls.get(7)!.draft = false;
  await k.settle();
  expect(k.change(7).state).toBe("merged");
  expect(k.change(7).headSha).toBe(head);
});

test("an enqueue of a queued draft again reads it from GitHub: marked ready and pushed to, it goes on to review", async () => {
  const k = await queuedDraft();
  const head = push(k, "pricing v2\n");
  k.gh.pulls.get(7)!.draft = false;
  // No pass of the train in between: the enqueue itself reads the PR.
  const again = await k.enqueue(7);
  expect(again.changeId).toBe("X1");
  expect(again.lastError).not.toBe(DRAFT);
  expect(["reviewing", "ready"]).toContain(again.state);
  expect(again.headSha).toBe(head);
});

test("an enqueue of a queued draft that is still a draft records its new head and stays a draft", async () => {
  const k = await queuedDraft();
  const head = push(k, "pricing v2\n");
  const again = await k.enqueue(7);
  expect(again).toMatchObject({ state: "queued", lastError: DRAFT, headSha: head });
});

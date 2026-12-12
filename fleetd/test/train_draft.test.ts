// A PR queued on the train as a draft (states.ts `DRAFT`): it follows its pushes while a draft, moves on by itself
// once it is marked ready, and an enqueue of it again reads it from GitHub then, not what the train last saw. Orvo's
// #202 sat as "draft, waiting to be marked ready" at its first head after it was marked ready with green CI.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { changeNext } from "../src/hub/train/notes.ts";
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

test("a closed queued draft leaves on the enqueue's read or on the next sweep", async () => {
  for (const reread of [true, false]) {
    const k = await queuedDraft();
    k.gh.pulls.get(7)!.state = "closed";
    if (reread) await k.enqueue(7);
    else await k.settle();
    expect(k.change(7)).toMatchObject({ state: "abandoned", lastError: "was closed" });
    expect(k.host.wakes.at(-1)).toContain("PR #7 left the train: was closed");
    expect(changeNext(k.change(7))).toContain("closed without merging");
  }
});

/** A green run for any head; `during` runs first, each time the train reads a head's checks. */
const green = (during: () => void) => () => {
  during();
  return [{ id: 1, name: "ci", status: "completed", conclusion: "success", html_url: "https://github.com/acme/storefront/actions/runs/1" }];
};

// Orvo's #287: enqueued ready, turned back into a draft, and merged all the same. Teams keep a PR a draft until a
// stronger review has seen it (money, sign-in).
test("a PR turned back into a draft while in CI alone isn't merged at the end of its CI: it waits as a draft, and merges once marked ready", async () => {
  const k = new Kit();
  kits.push(k);
  k.pr(8, "fleetd/T8-pricing", { "pricing.md": "pricing\n" });
  await k.enqueue(8);
  k.gh.runs = green(() => {
    if (k.change(8)?.state === "ci") k.gh.pulls.get(8)!.draft = true;
  });
  await k.settle();
  expect(k.gh.log.filter((l) => l.startsWith("merge #"))).toEqual([]);
  expect(k.change(8)).toMatchObject({ state: "ready", lastError: DRAFT });
  k.gh.runs = green(() => {});
  k.gh.pulls.get(8)!.draft = false;
  await k.settle();
  expect(k.change(8).state).toBe("merged");
});

test("a batch whose member was turned back into a draft during its CI never lands: the other merges, the draft waits", async () => {
  const k = new Kit();
  kits.push(k);
  k.pr(11, "fleetd/T11-one", { "one.md": "1\n" });
  k.pr(12, "fleetd/T12-two", { "two.md": "2\n" });
  const batched = () => [...k.gh.pulls.values()].some((p) => p.branch === "fleetd/train/batch");
  k.gh.runs = green(() => {
    if (batched() && k.change(12)?.state === "ci") k.gh.pulls.get(12)!.draft = true;
  });
  await k.enqueue(11);
  await k.enqueue(12);
  await k.settle();
  expect(batched()).toBe(true);
  const batchPr = [...k.gh.pulls].find(([, p]) => p.branch === "fleetd/train/batch")![0];
  expect(k.gh.log).not.toContain(`merge #${batchPr}`);
  expect(k.change(11).state).toBe("merged");
  expect(k.change(12)).toMatchObject({ state: "ready", lastError: DRAFT });
  expect(k.gh.log).not.toContain("merge #12");
});

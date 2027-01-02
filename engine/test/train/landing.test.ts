// How the service lands changes: the cases it has in common with the self-hosted hub.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { landingCases, landingRestarts, pullRequestRules } from "fleetd/fakes/train";
import { db, landingOn, setup } from "./landing_kit.ts";
import { World } from "./landing_world.ts";

setup();

describe("pull requests", () => {
  landingCases(test, (setup) => landingOn("pr", setup), pullRequestRules);
  landingRestarts(test, (setup) => landingOn("pr", setup), pullRequestRules);
});
describe("direct", () => landingCases(test, (setup) => landingOn("direct", setup), { groups: false, skipped: "ci_failed" }));

test("a repo on pull requests keeps the same ordered GitHub calls, arguments and repeats", async () => {
  const w = await World.make(db);
  try {
    await w.write("agent-a", { a: "one\n" });
    const id = await w.pr("agent-a", "Add a");
    // A person holds the PR through review, then releases it to the repo worker.
    w.host.pulls.get(1)!.labels.add("hold");
    await w.finishReviews();
    w.host.pulls.get(1)!.labels.delete("hold");
    await w.until(async () => (await w.change(id)).state === "merged");
    expect(w.calls).toEqual(readFileSync(import.meta.dir + "/pr_calls.txt", "utf8").trimEnd().split("\n"));
  } finally {
    await w.stop();
  }
}, 60_000);

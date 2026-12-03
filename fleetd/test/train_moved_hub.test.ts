// A workspace that moved to fleetd cloud runs its trains there: the old hub's train holds, as its leads, agents and
// automations do (transfer/move.ts `moveHold`), and touches no PR, label or branch on GitHub. A moved hub
// kept taking `fleetd:next` off PRs the cloud's train had labelled.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Kit } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
setDefaultTimeout(30_000);

test("a moved workspace's train holds: a ready PR behind main is neither updated, labelled nor merged, until the move is undone", async () => {
  const k = new Kit();
  kits.push(k);
  k.pr(3, "fleetd/T3-held", { "three.md": "three\n" }, { labels: ["fleetd:next"] });
  k.commitMain({ "other.md": "main moved on\n" });
  await k.enqueue(3);
  k.host.movedTo = "this workspace moved to fleetd cloud (acme)";
  k.gh.log.length = 0;
  await k.settle();
  // Nothing on GitHub: no update of its branch, no label on or off, no status, no merge.
  expect(k.gh.log).toEqual([]);
  expect(k.gh.pulls.get(3)!.labels).toEqual(["fleetd:next"]);
  expect(k.change(3).state).toBe("ready");
  // The move undone (`hub_move_resume`): the train goes on, and the PR lands.
  k.host.movedTo = undefined;
  await k.settle();
  expect(k.change(3).state).toBe("merged");
});

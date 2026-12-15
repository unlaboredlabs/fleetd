// A PR that landed in a batch never goes back on the train (W769). On 2026-11-21 the hub restarted for an update
// between batch #498's landing comment on one member and that member's close: the PR stayed open, its merged Change
// carried no "not closed" note for reconcile, and the writers' ready pass put the landed head on the train again.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { GhOut, GhRunner } from "../src/hub/train/gh.ts";
import { httpError, Kit, REPO } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
setDefaultTimeout(30_000);

/** PR 11's close (its PATCH to closed): `fail` answers it with an HTTP error, `hang` never answers it, as a hub gone. */
type Close = { fail: number; hang: boolean; reached?: () => void };

/** A kit whose PRs 11 and 12, writers' ready PRs, are green and ready, with PR 11's close as `close` says. */
async function batched(close: Close): Promise<Kit> {
  const wrap = (gh: GhRunner): GhRunner => ({
    run(args: string[]): Promise<GhOut> {
      const closing = args.includes("PATCH") && args.some((a) => a.endsWith("/pulls/11")) && args.includes("state=closed");
      if (closing && close.hang) {
        close.reached?.();
        return new Promise(() => {});
      }
      if (closing && close.fail > 0) {
        close.fail -= 1;
        return Promise.resolve(httpError(502, "Bad Gateway"));
      }
      return gh.run(args);
    },
  });
  const k = new Kit({}, wrap);
  kits.push(k);
  for (const [n, branch] of [
    [11, "fleetd/T11-one"],
    [12, "fleetd/T12-two"],
  ] as const) {
    k.pr(n, branch, { [`${n}.md`]: `${n}\n` });
    // A writer still at work: the ready pass looks at its open PR each pass.
    k.host.tasks.get(`T${n}`)!.state = "running";
    k.host.branches.set(`T${n}`, branch);
    await k.enqueue(n);
  }
  return k;
}

/** `n` passes of the train, a minute apart, whether or not they take anything. */
async function passes(k: Kit, n: number, train = k.train): Promise<void> {
  for (let i = 0; i < n; i++) {
    k.clock.ms += 61_000;
    await train.step(REPO);
  }
}

const landingComments = (k: Kit, n: number) => k.gh.pulls.get(n)!.comments.filter((c) => c.startsWith("Merged by the train in "));

test("a hub gone between a member's landing comment and its close: the restarted train closes it and queues nothing", async () => {
  let reached!: () => void;
  const atClose = new Promise<void>((r) => (reached = r));
  const close: Close = { fail: 0, hang: true, reached };
  const k = await batched(close);
  // The pass lands the batch, comments on PR 11 and never hears back from its close: the hub restarts there.
  void k.settle();
  await atClose;
  // An update waits for this before it restarts the hub (hub-update.test.ts).
  expect(k.train.landings).toBe(1);
  expect(landingComments(k, 11)).toHaveLength(1);
  expect(k.gh.pulls.get(11)!.state).toBe("open");
  close.hang = false;
  const train = k.restarted();
  const reviewed = k.gate.reviewed.length;
  await passes(k, 5, train);
  // PR 12 is finished by the restart's recovery, PR 11 by reconcile: both closed, each commented once.
  expect(k.gh.pulls.get(11)!.state).toBe("closed");
  expect(k.gh.pulls.get(12)!.state).toBe("closed");
  expect(landingComments(k, 11)).toHaveLength(1);
  expect(landingComments(k, 12)).toHaveLength(1);
  const changes = train.records.list({ repo: REPO, limit: 50 });
  expect(changes.map((c) => [c.prNumber, c.state]).sort()).toEqual([
    [11, "merged"],
    [12, "merged"],
  ]);
  expect(k.gate.reviewed.length).toBe(reviewed);
  expect(train.landings).toBe(0);
  expect(k.host.eventsOf("change.queued")).toHaveLength(2);
});

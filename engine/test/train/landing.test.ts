import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { landingCases, pullRequestRules, type Landing, type Setup } from "fleetd/fakes/train";
import { database, type TestDb } from "../harness.ts";
import { World } from "./landing_world.ts";

let db: TestDb;
beforeAll(async () => void (db = await database()));
afterAll(async () => await db?.drop());

const writes = /^(rebase|merge|deleteBranch|createBranch|mergeInto|status|comment|addLabel|removeLabel|createLabel|openPull|close|editBody|retarget)$/;

async function pullRequests({ crash, noCi }: Setup): Promise<Landing> {
  const w = await World.make(db, { checkMs: 60_000 });
  const { host } = w;
  if (noCi) [host.requires, host.workflows] = [[], []];
  const ids: string[] = [];
  const landing: Landing = {
    points: [],
    async submit(files) {
      const branch = "agent-" + ids.length;
      await w.write(branch, files);
      ids.push(await w.ready(branch, "Add " + branch));
    },
    async redo(i, files) {
      await w.write("agent-" + i, files);
      await w.until(async () => (await w.change(ids[i]!)).state !== "needs_rebase");
    },
    release: () => w.person(ids[0]!, "release"),
    async run(during) {
      // For concurrent submissions let all the initial reviews and branch checks finish before
      // the repo worker takes the line. A runner's speed must never decide whether a batch forms.
      if (ids.length > 1 && (await w.records()).every((c) => c.state === "queued")) {
        for (const check of host.checks.values()) check.doneMs = w.now();
        await w.finishReviews();
      }
      if (during) {
        await w.until(async () => (await w.change(ids[0]!)).state === "ci");
        if (during === "push main") this.outside = await w.write("main", { outside: "other\n" });
        else await w.person(ids[0]!, during);
      }
      if (during === "hold" || during === "withdraw") await w.pass(10 * 60_000);
      else {
        await w.until(async () => {
          const records = await w.records();
          return records.length === ids.length && records.every((c) => ["merged", "ci_failed", "needs_rebase", "abandoned"].includes(c.state));
        });
      }
      const changes = await w.records();
      for (const c of changes) {
        if (!c.mergedSha || noCi) continue;
        const head = host.tested.get(c.mergedSha)!;
        expect(await host.treeOf(head)).toEqual(await host.treeOf(c.mergedSha));
        expect(host.checks.get(head)?.result).toBe((await host.git("ls-tree", "--name-only", head)).includes("SKIP") ? "skipped" : "success");
      }
      return changes;
    },
    git: (...args) => host.git(...args),
    told: () => w.told,
    stop: () => w.stop(),
  };
  const seen = new Map<string, number>();
  w.onCall = async (at, server) => {
    if (server !== "one") return;
    const nth = (seen.get(at) ?? 0) + 1;
    seen.set(at, nth);
    const method = at.split(" ")[1]!;
    if (!writes.test(method) && !(nth === 1 && ["pull", "diff", "checks", "commit"].includes(method))) return;
    const point = at + " " + nth;
    landing.points.push(point);
    if (crash !== point) return;
    landing.crashed = point;
    w.die();
  };
  return landing;
}

landingCases(test, pullRequests, pullRequestRules);

test("a repo on pull requests keeps the same ordered GitHub calls, arguments and repeats", async () => {
  const w = await World.make(db);
  try {
    await w.write("agent-a", { a: "one\n" });
    const id = await w.ready("agent-a", "Add a");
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

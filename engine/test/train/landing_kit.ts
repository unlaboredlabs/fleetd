// What the landing*.test.ts files share: a repo on pull requests or landed on directly, for the cases the service and the
// self-hosted hub have in common, and the checks of a change that landed.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Change } from "fleetd/contracts";
import type { Landing, Setup } from "fleetd/fakes/train";
import { changeLabel, isOwn } from "fleetd/shared/git_host";
import { database, type TestDb } from "../harness.ts";
import { landBranch } from "../../src/train/own_host.ts";
import { World } from "./landing_world.ts";

export let db: TestDb;
/** Once in each file: its own database. */
export function setup(): void {
  beforeAll(async () => void (db = await database()));
  afterAll(async () => await db?.drop());
}

const writes = /^(make|point|drop|advance|updateRefs|rebase|merge|deleteBranch|createBranch|mergeInto|status|comment|addLabel|removeLabel|createLabel|openPull|close|editBody|retarget)$/;

export async function checkDirect(w: World, c: Change, noCi = false) {
  const { host } = w;
  const sha = c.mergedSha!;
  expect(c.headSha).toBe(sha);
  expect(await host.git("log", "-1", "--format=%(trailers:key=Change,valueonly)", sha)).toBe(changeLabel(c.prNumber));
  expect((await host.git("show", "-s", "--format=%P", sha)).split(" ")).toHaveLength(1);
  const [record] = await w.db.admin`select landed_sha from own_changes where team_id = ${w.teamId} and repo = ${c.repo} and number = ${c.prNumber}`;
  expect(record?.landed_sha).toBe(sha);
  const [landing] = await w.db.admin`select data from change_history where team_id = ${w.teamId} and repo = ${c.repo}
    and number = ${c.prNumber} and data ->> 'what' = 'landed'`;
  expect(landing?.data).toMatchObject({ sha, allowedBy: { rule: "Merge train" } });
  expect(c.byHand).toBeUndefined();
  if (!noCi) {
    const check = host.checks.get(sha);
    expect(check?.result).toBe("success");
    expect(check!.doneMs).toBeLessThanOrEqual(host.landedAt.get(sha)!);
  }
}

export async function landingOn(way: "pr" | "direct", { crash, noCi }: Setup): Promise<Landing> {
  const w = await World.make(db, { checkMs: 60_000 });
  const { host } = w;
  if (noCi) [host.requires, host.workflows] = [[], []];
  const ids: string[] = [];
  const landing: Landing = {
    points: [],
    async submit(files) {
      const branch = "agent-" + ids.length;
      await w.write(branch, files);
      ids.push(await w[way](branch, "Add " + branch));
    },
    async redo(i, files) {
      await w.write("agent-" + i, files);
      await w.until(async () => (await w.change(ids[i]!)).state !== "needs_rebase");
    },
    release: () => w.person(ids[0]!, "release"),
    async run(during) {
      // For concurrent submissions let all the initial reviews and branch checks finish before
      // the repo worker takes the line. A runner's speed must never decide whether a batch forms.
      if (way === "pr" && ids.length > 1 && (await w.records()).every((c) => c.state === "queued")) {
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
      if (way === "direct") expect(host.pulls.size).toBe(0);
      for (const c of changes) {
        expect(isOwn(c.prNumber)).toBe(way === "direct");
        if (!c.mergedSha) continue;
        if (way === "direct") {
          await checkDirect(w, c, noCi);
          if (!crash) expect(await host.tip(landBranch(c.prNumber))).toBeUndefined();
          continue;
        }
        if (noCi) continue;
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
    if (!writes.test(method) && !(nth === 1 && (way === "direct" || ["pull", "diff", "checks", "commit"].includes(method)))) return;
    const point = at + " " + nth;
    landing.points.push(point);
    if (crash !== point) return;
    landing.crashed = point;
    w.die();
  };
  return landing;
}

export function trainCase(name: string, run: (w: World, start: string) => Promise<void>, mergeMode = "test_first") {
  test(name, async () => {
    const w = await World.make(db, { mergeMode, checkMs: 60_000 });
    try {
      await run(w, (await w.host.tip("main"))!);
    } finally {
      await w.stop();
    }
  }, 60_000);
}

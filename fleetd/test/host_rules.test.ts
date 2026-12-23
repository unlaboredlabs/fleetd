// The rules of a git host that can't do everything GitHub does (hub/train/host_rules.ts), as the cloud's train will
// call them too; what the train's own parts around them keep and say; and that on GitHub each answers as before.
import { expect, test } from "bun:test";
import { globbed } from "../src/hosts/origin_checks.ts";
import type { CheckRun } from "../src/hub/train/checks.ts";
import { rerequests } from "../src/hub/train/connect.ts";
import * as rules from "../src/hub/train/host_rules.ts";
import { rows } from "../src/hub/metrics/no_host.ts";
import { ChangeRecords } from "../src/hub/train/records.ts";
import { Fast, gated } from "../src/hub/train/rules.ts";
import type { Train } from "../src/hub/train/service.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { HostKit } from "./host_kit.ts";

const GITHUB = "acme/widgets";
const CAFE = "git.cafe/acme/widgets";
const ORIGIN = "origin.cursor.com/acme/widgets";
const A = "a".repeat(40);
const B = "b".repeat(40);
const run = (id: number, conclusion: string, more: Partial<CheckRun> = {}): CheckRun => ({ id, name: "ci", head_sha: A, status: "completed", conclusion, ...more });

test("on GitHub every rule answers what the train always did", () => {
  expect(rules.noBatches(GITHUB)).toBeUndefined();
  expect(rules.rebasesWithGit(GITHUB)).toBe(false);
  expect(rules.diffsWithGit(GITHUB)).toBe(false);
  expect(rules.namesBase(GITHUB)).toBe(false);
  expect(rules.readsMergeBack(GITHUB)).toBe(false);
  expect(rules.rerunsJobs(GITHUB)).toBe(true);
  expect(rules.rerunAs(GITHUB, run(7, "failure"))).toEqual({ kind: "job" });
  expect(rules.provesApproval(GITHUB)).toBe(false);
  expect(rules.holdsForApproval(GITHUB, undefined)).toBe(false);
  expect(rules.holdsForApproval(GITHUB, "APPROVED")).toBe(false);
  expect(rules.holdsForApproval(GITHUB, "REVIEW_REQUIRED")).toBe(true);
  expect(rules.holdsForRules(GITHUB, ["not read"])).toBeUndefined();
  expect(rules.awaitsHostChecks(GITHUB, "Waiting for ci")).toBe(false);
  const runs = [run(1, "success")];
  expect(rules.awaitReruns(GITHUB, A, runs, new Map())).toBe(runs);
});

test("on GitCafe a whole workflow run goes again, on Origin the one check, and one that can't be traced stands", () => {
  expect(rules.noBatches(CAFE)).toBe("GitCafe has no way to test PRs together, so they merge one by one");
  expect(rules.noBatches(ORIGIN)).toBe("Origin has no way to test PRs together, so they merge one by one");
  expect(rules.rerunAs(CAFE, run(7, "failure", { run_id: 5 }))).toEqual({ kind: "run", run: 5 });
  expect(rules.rerunAs(CAFE, run(7, "failure"))).toBeUndefined();
  expect(rules.rerunAs(ORIGIN, run(7, "failure"))).toEqual({ kind: "ask", check: 7 });
});

test("a result from before a re-run was asked for never counts, a pass least of all", () => {
  // GitCafe: the run that went again. Origin: the request, or the result it was asked over when that is newer.
  expect(rules.rerunFloor(CAFE, run(5, "failure", { run_id: 5 }), 100)).toBe(5);
  expect(rules.rerunFloor(ORIGIN, run(5, "failure"), 100)).toBe(100);
  expect(rules.rerunFloor(ORIGIN, run(105, "failure"), 100)).toBe(105);
  for (const [repo, floor] of [[CAFE, 5], [ORIGIN, 100]] as const) {
    const asked = new Map([["ci", floor]]);
    for (const at of [floor - 1, floor]) {
      const [seen] = rules.awaitReruns(repo, A, [run(at, "success", { run_id: at })], asked);
      expect(seen).toMatchObject({ name: "ci", status: "in_progress", conclusion: null });
    }
    const fresh = run(floor + 1, "success", { run_id: floor + 1 });
    expect(rules.awaitReruns(repo, A, [fresh], asked)).toEqual([fresh]);
    // Out of the host's list until it starts: still waited for.
    expect(rules.awaitReruns(repo, A, [], asked)).toMatchObject([{ name: "ci", head_sha: A, status: "in_progress" }]);
  }
  // The new run itself is still waited for until it finishes, whichever checks the base requires.
  const going = { ...run(200, "success"), status: "in_progress", conclusion: null };
  expect(rules.awaitReruns(CAFE, A, [going], new Map([["ci", 100]]))).toMatchObject([{ ...going, asked_again: true }]);
  // Whichever checks the base requires, but not one left for after the merge.
  const waiting = rules.awaitReruns(ORIGIN, A, [run(1, "failure")], new Map([["ci", 100]]));
  expect(gated(waiting, new Fast(["build"], { fastChecks: [], afterMerge: [] }))).toEqual(waiting);
  expect(gated(waiting, new Fast(["build"], { fastChecks: [], afterMerge: ["ci"] }))).toEqual([]);
});

test("only an approval the host knows to be another person's lets a PR past a base that requires one", () => {
  for (const repo of [CAFE, ORIGIN]) {
    for (const said of [undefined, "unsupported", "REVIEW_REQUIRED", "CHANGES_REQUESTED", "COMMENTED"]) expect(rules.holdsForApproval(repo, said)).toBe(true);
    expect(rules.holdsForApproval(repo, "APPROVED")).toBe(false);
    expect(rules.holdsForRules(repo, [])).toBeUndefined();
    expect(rules.holdsForRules(repo, ["a rule", "another"])).toBe("a rule");
  }
});

test("a merge read back counts only as the checked head on the checked base", () => {
  const asked = { sha: A, base: { ref: "main", sha: B } };
  const at = { merged: true, merge_commit_sha: "C".repeat(40), head: { sha: A.toUpperCase() }, base: { ref: "main" }, on: B };
  expect(rules.landedAs(CAFE, asked, at)).toEqual({ kind: "merged", sha: "c".repeat(40) });
  expect(rules.landedAs(CAFE, asked, { ...at, merged: false })).toBeUndefined();
  // Merged, but the host names no commit yet: read again.
  expect(rules.landedAs(CAFE, asked, { ...at, merge_commit_sha: null })).toBeUndefined();
  expect(rules.landedAs(CAFE, asked, { ...at, head: { sha: B } })).toMatchObject({ kind: "refused", status: rules.UNEXPECTED_LANDING });
  expect(rules.landedAs(ORIGIN, asked, { ...at, base: { ref: "other" } })).toEqual({
    kind: "refused",
    status: rules.UNEXPECTED_LANDING,
    message: "Origin unexpected landing: aaaaaaaa merged into other at bbbbbbbb as cccccccc, not the checked aaaaaaaa into main at bbbbbbbb",
  });
  // Another commit of the same base, one the host doesn't name, or a parent merged with it: never as checked.
  for (const off of [{ on: "d".repeat(40) }, { on: undefined }, { parent: 12 }]) {
    expect(rules.landedAs(ORIGIN, asked, { ...at, ...off })).toMatchObject({ kind: "refused", status: rules.UNEXPECTED_LANDING });
  }
});

test("the clients' refusals are told apart: a parent first, a check still to come, anything else", () => {
  expect(rules.parentFirst("Merge parent #12 first. Origin merges the whole stack below this PR.")).toBe(true);
  expect(rules.parentFirst("Base branch moved")).toBe(false);
  expect(rules.awaitsHostChecks(ORIGIN, "Origin checks have not passed")).toBe(true);
  expect(rules.awaitsHostChecks(CAFE, "Waiting for ci")).toBe(true);
  expect(rules.awaitsHostChecks(ORIGIN, "Waiting for independent review on Origin")).toBe(false);
  expect(rules.mergeRefused(CAFE, 403, "no")).toBe("GitCafe refused the merge (HTTP 403): no");
});

test("Origin's client keeps when it asked for a check beside the train's own requests, and reads back only its own", async () => {
  const db = HubDb.memory();
  const t = { records: new ChangeRecords(db), nowMs: () => 1_000 } as unknown as Train;
  const store = rerequests(t);
  t.records.putAsked(ORIGIN, A, [["ci", 50]], 1_000);
  await store.record(ORIGIN, A, "app/ci", 60);
  await store.record(ORIGIN, A, "app/ci", 55);
  expect(await store.read(ORIGIN, A)).toEqual(new Map([["app/ci", 60]]));
  expect(t.records.askedAgain(ORIGIN, A)).toEqual(new Map([["ci", 50], ["app/ci", 60]]));
  // The host's refusal drops the train's own alone.
  t.records.dropAsked(ORIGIN, A, [["ci", 50]]);
  expect(t.records.askedAgain(ORIGIN, A)).toEqual(new Map([["app/ci", 60]]));
  db.close();
});

test("Origin's rule patterns match as Bun.Glob does", () => {
  const refs = ["refs/heads/main", "refs/heads/release/1.2", "refs/heads/release/a/b", "refs/heads/maín", "refs/heads/x+y", "refs/heads/release"];
  for (const pattern of ["refs/heads/main", "refs/heads/*", "refs/heads/**", "refs/heads/release/*", "refs/**/b", "**", "refs/heads/ma?n", "refs/heads/release/**", "refs/heads/x+y", "refs/heads/m*n", "*/heads/main", "refs/heads/release/1.?"]) {
    for (const ref of refs) expect([pattern, ref, globbed(pattern, ref)]).toEqual([pattern, ref, new Bun.Glob(pattern).match(ref)]);
  }
});

test("a merge whose commit has no fleetd trailers is the train's by fleetd's own record", async () => {
  const k = new HostKit("origin");
  k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
  await k.enqueue(1);
  await k.settle();
  const sha = k.change(1).mergedSha!;
  const commit = { sha, parents: [A, B], atMs: 1, authorName: "someone", subject: "Merge pull request #1" };
  const row = rows(k.db, "origin.cursor.com/acme/storefront", "main", undefined, [commit])[0]!;
  expect(row).toMatchObject({ route: "train", taskId: "T1" });
  k.done();
});

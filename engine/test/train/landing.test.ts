import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { landingCases, pullRequestRules, type Landing, type Setup } from "fleetd/fakes/train";
import { CI_RUNNING_TIMEOUT_MS, CI_TIMED_OUT } from "fleetd/hub/train/notes";
import type { Change, PrGetOutput, PrHoldOutput, PrOpenOnHostOutput, PrWithdrawOutput } from "fleetd/contracts";
import { changeLabel, isOwn, prUrl } from "fleetd/shared/git_host";
import { database, limitBot, type TestDb } from "../harness.ts";
import { GithubError } from "../../src/github/index.ts";
import { GithubUnavailable } from "../../src/train/host.ts";
import { landBranch } from "../../src/train/own_host.ts";
import { World } from "./landing_world.ts";

let db: TestDb;
beforeAll(async () => void (db = await database()));
afterAll(async () => await db?.drop());

const writes = /^(make|point|drop|advance|updateRefs|rebase|merge|deleteBranch|createBranch|mergeInto|status|comment|addLabel|removeLabel|createLabel|openPull|close|editBody|retarget)$/;

async function checkDirect(w: World, c: Change, noCi = false) {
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

async function landingOn(way: "pr" | "direct", { crash, noCi }: Setup): Promise<Landing> {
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

describe("pull requests", () => landingCases(test, (setup) => landingOn("pr", setup), pullRequestRules));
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

function trainCase(name: string, run: (w: World, start: string) => Promise<void>, mergeMode = "test_first") {
  test(name, async () => {
    const w = await World.make(db, { mergeMode, checkMs: 60_000 });
    try {
      await run(w, (await w.host.tip("main"))!);
    } finally {
      await w.stop();
    }
  }, 60_000);
}

trainCase("a late request and the first of 51 draft threads send a direct landing back to review", async (w, start) => {
  const branch = "agent-a";
  const head = await w.write(branch, { a: "one\n" });
  const id = await w.direct(branch, "Add a");
  w.host.pulls.set(37, { number: 37, draft: true, branch, head, base: "main", title: "Add a", body: "", closed: false, labels: new Set(), createdMs: w.now() });
  await db.admin`update own_changes set host_marker = gen_random_uuid(), host_pr = 37 where team_id = ${w.teamId}`;
  let late = false;
  let resolved = false;
  w.onCall = (at) => { if (at === "before advance") late = true; };
  const person = { authorAssociation: "MEMBER", author: { login: "ada" } };
  w.host.github.people = async (_s, _t, _r, _ids, before) => {
    const more = { hasPreviousPage: true, startCursor: "earlier" };
    const last = { hasPreviousPage: false };
    return { repository: { p37: {
      reviews: before?.reviews ? { pageInfo: last, nodes: [{ ...person, databaseId: 1, state: "CHANGES_REQUESTED", body: "test the edge" }] }
        : { pageInfo: late && !resolved ? more : last, nodes: [] },
      reviewThreads: before?.threads ? { pageInfo: last, nodes: [{ isResolved: false, comments: { nodes: [{ ...person, databaseId: 2, body: "handle zero" }] } }] }
        : { pageInfo: late && !resolved ? more : last, nodes: Array(50).fill({ isResolved: true }) },
    } } };
  };
  await w.until(async () => late && (await w.change(id)).state === "reviewing" && w.told.some((text) => text.includes("handle zero")));
  expect(w.told.join(" ")).toContain("test the edge");
  await w.pass(120_000);
  expect(await w.host.tip("main")).toBe(start);
  expect((await w.change(id)).state).toBe("reviewing");
  resolved = true;
  await w.until(async () => (await w.change(id)).state === "merged");
});

trainCase("even in verify_after a direct change needs green checks before main", async (w, start) => {
  // GitHub itself would allow this push. The train has to refuse it.
  w.host.requires = [];
  await w.write("agent-a", { FAIL: "red\n" });
  const id = await w.direct("agent-a", "Break the build");
  await w.until(async () => ["ci_failed", "merged"].includes((await w.change(id)).state));
  expect(await w.host.tip("main")).toBe(start);
  expect((await w.change(id)).state).toBe("ci_failed");
  expect(w.host.pulls.size).toBe(0);
}, "verify_after");

trainCase("main moves just before the push, so a fresh commit is checked and lands on top", async (w, start) => {
  await w.write("agent-a", { a: "one\n" });
  const id = await w.direct("agent-a", "Add a");
  let outside: string | undefined;
  w.onCall = async (at) => {
    if (at === "before updateRefs" && !outside) outside = await w.write("main", { other: "other\n" });
  };
  await w.until(async () => (await w.change(id)).state === "merged");
  const change = await w.change(id);
  expect(outside).toBeDefined();
  expect(await w.host.git("rev-list", "--reverse", start + "..main")).toBe(outside + "\n" + change.mergedSha);
  expect(await w.host.git("show", "main:a")).toBe("one");
  expect(await w.host.git("show", "main:other")).toBe("other");
  await checkDirect(w, change);
  expect(w.host.pulls.size).toBe(0);
});

trainCase("the lead of a change without a pull request hears in plain words what is different once it lands", async (w) => {
  await w.write("agent-a", { a: "one\n" });
  const id = await w.direct("agent-a", "Add a", { body: "In plain words: The page opens at once.\n\nCaches it." });
  await w.until(async () => (await w.change(id)).state === "merged");
  const told = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${w.teamId}`;
  expect(told.filter((r) => r.text.includes("C1 merged")).map((r) => r.text.split("\n").at(-1))).toEqual(["  In plain words, from its writer: The page opens at once."]);
});

trainCase("a change without a pull request that a person merges opens with what is different", async (w) => {
  await db.admin`update project_settings set merges = null, merge_mode = null where team_id = ${w.teamId}`;
  await w.write("agent-a", { a: "one\n" });
  await w.direct("agent-a", "Add a", { body: "In plain words: The page opens at once.\n\nCaches it." });
  const said = async () => (await db.admin<{ text: string }[]>`select data ->> 'text' as text from chat_messages where team_id = ${w.teamId}`).filter((m) => m.text.includes("ready to merge"));
  await w.until(async () => (await said()).length > 0);
  expect((await said()).map((m) => m.text.split("\n```")[0]!.trim())).toEqual(["The page opens at once.\n\n“Add a” is ready to merge: it passed review and its checks."]);
});

trainCase("a refused direct write cannot authorize the owner landing that commit after a hold", async (w) => {
  await w.write("agent-a", { a: "one\n" });
  const id = await w.direct("agent-a", "Add a");
  let refused = false;
  w.onCall = (at) => {
    if (at !== "before updateRefs") return;
    refused = true;
    throw new GithubError("refused", 403);
  };
  await w.until(async () => refused);
  await w.person(id, "hold");
  const { headSha, repo, prNumber } = await w.change(id);
  await w.host.set("main", headSha);
  await w.until(async () => (await w.change(id)).state === "merged");
  expect(w.host.landedAt.has(headSha)).toBe(false);
  expect((await w.change(id)).byHand).toBe(true);
  const [row] = await db.admin`select data from change_history where team_id = ${w.teamId}
    and repo = ${repo} and number = ${prNumber} and data ->> 'what' = 'landed'`;
  expect(row!.data.allowedBy).toBeUndefined();
});

trainCase("the owner deletes one branch and lands another outside the train", async (w, start) => {
  await w.write("agent-a", { a: "one\n" });
  const tip = await w.write("agent-b", { b: "two\n" });
  await w.direct("agent-a", "Add a");
  await w.direct("agent-b", "Add b");
  await w.until(async () => (await w.records()).some((c) => c.state === "ci"));
  await w.host.git("update-ref", "-d", "refs/heads/agent-a");
  await w.host.set("main", tip);
  await w.until(async () => (await w.records()).map((c) => c.state).join() === "abandoned,merged");
  await w.pass(10 * 60_000);
  expect((await w.records()).map((c) => [c.state, c.mergedSha])).toEqual([["abandoned", undefined], ["merged", tip]]);
  expect(await w.host.git("rev-list", start + "..main")).toBe(tip);
  expect(w.host.pulls.size).toBe(0);
});

trainCase("one bot and one order land a direct change and a pull request in different repos", async (w) => {
  const other = await w.addRepo("acme/cli");
  expect(await w.landing()).toEqual({ [w.host.repo]: "pull_requests", [other.repo]: "pull_requests" });
  expect(await w.landing("fleetd")).toEqual({ [w.host.repo]: "fleetd", [other.repo]: "pull_requests" });
  await w.write("agent-a", { a: "one\n" });
  await other.push("agent-b", await other.commit(await other.tip("main"), { b: "two\n" }, "Add b"));
  await w.ready("agent-a", "Add a");
  await w.ready("agent-b", "Add b", other.repo);
  await w.until(async () => (await w.records()).every((c) => c.state === "merged"));
  const changes = await w.records();
  expect(changes.map((c) => [c.repo, changeLabel(c.prNumber), c.mergedSha])).toEqual([
    [w.host.repo, "C1", await w.host.tip("main")],
    [other.repo, "#1", await other.tip("main")],
  ]);
  await checkDirect(w, changes[0]!);
  expect(changes[0]!.workstreamId).toBe(changes[1]!.workstreamId);
  for (const host of [w.host, other]) expect(await host.git("rev-list", "--count", "main")).toBe("2");
  expect(await w.host.git("diff", "--name-only", "main^", "main")).toBe("a");
  expect(await other.git("diff", "--name-only", "main^", "main")).toBe("b");
  expect(w.host.pulls.size).toBe(0);
  expect(other.pulls.get(1)?.mergedSha).toBe(changes[1]!.mergedSha);
});

trainCase("an outside pull request and a direct change share a queue and land separately", async (w, start) => {
  expect(await w.landing("fleetd")).toEqual({ [w.host.repo]: "fleetd" });
  await w.write("outside", { a: "one\n" });
  const pr = await w.pr("outside", "Add a", { outside: true });
  await w.plan(pr);
  await w.write("agent-b", { b: "two\n" });
  await w.ready("agent-b", "Add b");
  await w.finishReviews();
  await w.until(async () => (await w.records()).every((c) => c.state === "merged"));
  const changes = await w.records();
  expect(changes.map((c) => changeLabel(c.prNumber))).toEqual(["#1", "C1"]);
  await checkDirect(w, changes[1]!);
  expect(changes[0]!.taskId).toBeUndefined();
  for (const c of changes) expect(c.reviews.some((r) => r.taskId && r.taskId !== c.taskId && r.patchId === c.patchId && !r.blocking)).toBe(true);
  expect(w.host.pulls.size).toBe(1);
  expect(w.host.pulls.get(1)?.mergedSha).toBe(changes[0]!.mergedSha);
  expect((await w.host.git("rev-list", start + "..main")).split("\n").sort()).toEqual(changes.map((c) => c.mergedSha!).sort());
  expect(await w.host.git("diff", "--name-only", start, "main")).toBe("a\nb");
});

for (const way of ["pr", "direct"] as const) {
  const base = "agent-base";
  for (const history of ["one direct change", "deleted branch", "only PRs"] as const) {
    trainCase(`${way} child moves to main after its parent lands (${history})`, async (w, start) => {
      if (history === "only PRs") {
        await w.write(base, { withdrawn: "old\n" });
        const old = await w.pr(base, "Withdrawn");
        await w.person(old, "withdraw");
        await w.until(async () => (await w.change(old)).state === "abandoned");
      }
      const tip = await w.write(base, { parent: "one\n" });
      const parent = await w[history === "only PRs" ? "pr" : "direct"](base, "Parent");
      await w.write("agent-child", { child: "two\n" }, tip);
      await w.until(async () => (await w.change(parent)).state === "merged");
      const child = await w[way]("agent-child", "Child", { base });
      if (history === "deleted branch") await w.host.git("update-ref", "-d", "refs/heads/" + base);
      await w.until(async () => (await w.change(child)).state === "merged");
      const c = await w.change(child);
      expect((await w.pull(child)).base.ref).toBe("main");
      expect(await w.host.git("rev-list", "--reverse", start + "..main")).toBe((await w.change(parent)).mergedSha + "\n" + c.mergedSha);
      expect(await w.host.git("diff", "--name-only", start, "main")).toBe("child\nparent");
      if (way === "direct") await checkDirect(w, c);
    });
  }

  // With direct history, reuse makes the parent ambiguous even if the child's own parent landed.
  for (const landed of [false, true]) trainCase(`${way} child stays held on a reused branch after its parent ${landed ? "landed with a lost reply" : "was withdrawn"}`, async (w, start) => {
    const original = await w.write(base, { original: "one\n" });
    const first = await w.direct(base, "Original");
    await w.write("agent-child", { child: "two\n" }, original);
    const reuse = () => w.write(base, { replacement: "three\n" }, start);
    let interrupted = false;
    if (landed) {
      w.onCall = async (at, server) => {
        if (at === "after advance" && server === "one") {
          // The write succeeded, but the reply was lost. By recovery even the writer ref has changed.
          await reuse();
          interrupted = true;
          w.die();
        }
      };
    } else await w.person(first, "withdraw");
    await w.until(async () => (await w.change(first)).state === (landed ? "merged" : "abandoned"));
    expect(interrupted).toBe(landed);
    if (!landed) await reuse();
    const second = await w.pr(base, "Replacement");
    if (landed) await w.person(second, "withdraw");
    await w.until(async () => (await w.change(second)).state === (landed ? "abandoned" : "merged"));
    const child = await w[way]("agent-child", "Child", { base });
    await w.pass(10 * 60_000);
    const record = await w.change(child);
    const parent = await w.change(landed ? first : second);
    expect(record.state).toBe("ready");
    expect((await w.pull(child)).base.ref).toBe(base);
    expect(record.lastError).toMatch(/held/i);
    expect(record.mergedSha).toBeUndefined();
    expect(await w.host.git("rev-list", start + "..main")).toBe(parent.mergedSha!);
    expect(await w.host.git("diff", "--name-only", start, "main")).toBe(landed ? "original" : "replacement");

    // The writer puts just the child's patch on main and changes its target explicitly.
    await w.write("agent-child", { child: "two\n" });
    await w.retarget(child, "main");
    await w.until(async () => (await w.change(child)).state === "merged");
    const updated = await w.change(child);
    expect(await w.host.git("rev-list", parent.mergedSha + "..main")).toBe(updated.mergedSha!);
    expect(await w.host.git("diff", "--name-only", parent.mergedSha!, "main")).toBe("child");
    if (way === "direct") await checkDirect(w, updated);
  });

  trainCase(`${way} sees an unrelated commit with the same contents before preparation`, async (w, start) => {
    const files = { a: "one\n" };
    const tip = await w.write("agent-a", files);
    const id = await w[way]("agent-a", "Add a");
    const outside = await w.write("main", files);
    expect(tip).not.toBe(outside);
    await w.pass(10 * 60_000);
    const c = await w.change(id);
    expect(await w.host.git("rev-list", start + "..main")).toBe(outside);
    expect(c.state).toBe("abandoned");
    expect(c.mergedSha).toBeUndefined();
    expect(c.lastError).toMatch(/already on main/i);
    if (way === "pr") expect(w.host.pulls.get(c.prNumber)?.closed).toBe(false);
    expect(w.told).toHaveLength(1);
    expect(w.told[0]).toMatch(/already on main/i);

    await w.write("agent-a", { b: "two\n" });
    const next = way === "pr" ? await w.enqueuePr(c.prNumber) : await w.direct("agent-a", "Add b");
    await w.until(async () => (await w.change(next)).state === "merged");
    const updated = await w.change(next);
    expect(updated.prNumber).toBe(c.prNumber);
    expect(await w.host.git("rev-list", outside + "..main")).toBe(updated.mergedSha!);
    expect(await w.host.git("show", "main:b")).toBe("two");
    if (way === "direct") await checkDirect(w, updated);
  });

  for (const permanent of [false, true]) {
    trainCase(`${way} preparation ${permanent ? "refusal goes to the writer" : "recovers after a transient failure"}`, async (w, start) => {
      await w.write("agent-a", { a: "one\n" });
      const id = await w[way]("agent-a", "Add a");
      // Losing three replies must not use up the three definite refusals that send a direct change back.
      let outages = 3;
      w.onCall = (at) => {
        if (at !== (way === "pr" ? "before rebase" : "before make")) return;
        if (permanent) throw new GithubError("refused", 403);
        if (outages > 0) {
          outages--;
          throw new GithubUnavailable("temporarily unavailable");
        }
      };
      await w.until(async () => ["needs_rebase", "merged"].includes((await w.change(id)).state), undefined, 60_000);
      const c = await w.change(id);
      if (permanent) {
        expect(c.state).toBe("needs_rebase");
        expect(c.lastError).toMatch(/refused/i);
        expect(w.told).toHaveLength(1);
        expect(await w.host.tip("main")).toBe(start);
      } else {
        expect(outages).toBe(0);
        expect(c.state).toBe("merged");
        expect(await w.host.git("rev-list", start + "..main")).toBe(c.mergedSha!);
        if (way === "direct") await checkDirect(w, c);
      }
    });
  }

  // A PR can still be labelled or closed on GitHub. A direct change cannot promise a stop
  // until the host has answered the outstanding write to main.
  for (const uncertain of [false, true]) for (const action of ["hold", "withdraw"] as const) {
    trainCase(`${way} ${action} after ${uncertain ? "a lost reply" : "a refused push"} to main`, async (w, start) => {
      await w.write("agent-a", { a: "one\n" });
      const id = await w[way]("agent-a", "Add a");
      let sent = false;
      w.onCall = (at) => {
        if (at !== (way === "direct" ? "before updateRefs" : "before merge")) return;
        sent = true;
        if (uncertain) throw new GithubUnavailable("lost reply");
        throw new GithubError("refused", 403);
      };
      await w.until(async () => sent);
      w.onCall = undefined;
      expect(await w.host.tip("main")).toBe(start);
      if (uncertain && way === "direct") {
        await expect(w.person(id, action)).rejects.toThrow(/confirmation|already have landed/i);
        await w.until(async () => (await w.change(id)).state === "merged");
        await checkDirect(w, await w.change(id));
        expect(await w.host.git("rev-list", start + "..main")).toBe((await w.change(id)).mergedSha!);
      } else {
        await w.person(id, action);
        await w.pass(5 * 60_000);
        expect(await w.host.tip("main")).toBe(start);
        expect((await w.change(id)).state).toBe(action === "hold" ? "ready" : "abandoned");
      }
    });
  }
}

for (const required of [true, false]) {
  trainCase(`direct skipped and missing checks block only their own changes (required: ${required})`, async (w, start) => {
    if (required) {
      // Another job passed on the same commit. It cannot stand in for the required one.
      const checks = w.host.github.checks;
      w.host.github.checks = async (...args) => {
        const reports = await checks(...args);
        reports.runs.push({ id: 2, name: "lint", status: "completed", conclusion: "success" });
        return reports;
      };
    } else w.host.requires = [];
    await w.write("agent-skip", { SKIP: "skipped\n" });
    await w.write("agent-missing", { NEVER: "missing\n" });
    await w.write("agent-ok", { passed: "green\n" });
    const skip = await w.direct("agent-skip", "Skipped");
    const missing = await w.direct("agent-missing", "Missing");
    const ok = await w.direct("agent-ok", "Green");
    await w.until(async () => ["ci_failed", "merged"].includes((await w.change(skip)).state));
    const skipped = await w.change(skip);
    expect(skipped.state).toBe("ci_failed");
    expect(skipped.lastError).toContain("(skipped)");
    // Give other jobs two minutes after the last optional skip. A required skip is final.
    const grace = required ? 0 : 120_000;
    const waited = w.now() - w.host.checks.get(skipped.headSha)!.doneMs;
    expect(waited).toBeGreaterThanOrEqual(grace);
    expect(waited).toBeLessThan(grace + 60_000);
    await w.until(async () => (await w.change(missing)).state === "ci");
    const waiting = w.now();
    await w.until(async () => ["ci_failed", "merged"].includes((await w.change(missing)).state), undefined, 120_000);
    const absent = await w.change(missing);
    expect(absent.state).toBe("ci_failed");
    expect(w.now() - waiting).toBeGreaterThanOrEqual(CI_RUNNING_TIMEOUT_MS);
    expect(absent.lastError).toContain(CI_TIMED_OUT);
    await w.until(async () => (await w.change(ok)).state === "merged");
    const green = await w.change(ok);
    expect(await w.host.git("rev-list", start + "..main")).toBe(green.mergedSha!);
    expect(await w.host.git("diff", "--name-only", start, "main")).toBe("passed");
    expect(skipped.mergedSha).toBeUndefined();
    expect(absent.mergedSha).toBeUndefined();
    expect(w.host.pulls.size).toBe(0);
    await checkDirect(w, green);
  });

  trainCase(`a delayed green check after an optional skip lets a direct change land (required: ${required})`, async (w, start) => {
    if (!required) w.host.requires = [];
    // The required job can arrive even after the two-minute grace for repos without requirements.
    const checks = w.host.github.checks;
    w.host.github.checks = async (...args) => {
      const reports = await checks(...args);
      const job = w.host.checks.get(args[3]);
      if (job) {
        if (w.now() < job.doneMs) reports.runs = [];
        reports.runs.push({ id: 2, name: "lint", status: "completed", conclusion: "skipped", completed_at: new Date(job.atMs).toISOString() });
      }
      return reports;
    };
    await w.write("agent-a", { a: "one\n" });
    const id = await w.direct("agent-a", "Add a");
    await w.until(async () => (await w.change(id)).state === "ci");
    const job = w.host.checks.get((await w.change(id)).headSha)!;
    if (required) job.doneMs = job.atMs + 180_000;
    await w.until(async () => ["ci_failed", "merged"].includes((await w.change(id)).state));
    const change = await w.change(id);
    expect(change.state).toBe("merged");
    expect(await w.host.git("rev-list", start + "..main")).toBe(change.mergedSha!);
    expect(w.host.pulls.size).toBe(0);
    await checkDirect(w, change);
  });
}

trainCase("a limited bot's optional skip without times waits its two minutes too, then fails", async (w, start) => {
  w.host.requires = [];
  const checks = w.host.github.checks;
  w.host.github.checks = async (...args) => {
    const reports = await checks(...args);
    return { ...reports, runs: reports.runs.map(({ started_at: _, completed_at: __, ...run }) => run) };
  };
  await w.write("agent-skip", { SKIP: "skipped\n" });
  const id = await w.direct("agent-skip", "Skipped");
  await w.until(async () => (await w.change(id)).state === "ci");
  // From here only the service's own jobs act on the change: nobody else may see its bot.
  await limitBot(db, w.teamId, { machineId: "m1", projectId: "p1" }, []);
  const since = async () => (await db.admin<{ since_ms: string }[]>`select since_ms from train_waits
    where team_id = ${w.teamId} and change_id = ${id} and kind = 'all_skipped'`)[0]?.since_ms;
  await w.until(async () => (await since()) !== undefined);
  const first = Number(await since());
  await w.until(async () => ["ci_failed", "merged"].includes((await w.change(id)).state));
  const change = await w.change(id);
  expect(change.state).toBe("ci_failed");
  expect(change.lastError).toContain("(skipped)");
  expect(w.now() - first).toBeGreaterThanOrEqual(120_000);
  expect(w.now() - first).toBeLessThan(180_000);
  expect(await w.host.tip("main")).toBe(start);
});

trainCase("a writer following earlier PR instructions after a flip still lands through that PR", async (w, start) => {
  expect(await w.landing()).toEqual({ [w.host.repo]: "pull_requests" });
  await w.write("agent-a", { a: "one\n" });
  expect(await w.landing("fleetd")).toEqual({ [w.host.repo]: "fleetd" });
  // The writer opened the PR on GitHub with instructions from before the switch.
  const id = await w.pr("agent-a", "Add a");
  expect(await w.ready("agent-a", "Add a")).toBe(id);
  await w.until(async () => (await w.change(id)).state === "merged");
  const main = await w.host.tip("main");
  expect(await w.host.git("rev-list", start + "..main")).toBe(main!);
  expect(await w.host.git("show", "main:a")).toBe("one");
  expect(w.host.pulls.get(1)?.mergedSha).toBe(main);
  expect((await w.records()).map((c) => [changeLabel(c.prNumber), c.mergedSha])).toEqual([["#1", main]]);
});

trainCase("a PR batch in its final checks finishes together after switching to direct landing", async (w, start) => {
  expect(await w.landing()).toEqual({ [w.host.repo]: "pull_requests" });
  for (const name of ["a", "b"]) {
    await w.write("agent-" + name, { [name]: name + "\n" });
    await w.ready("agent-" + name, "Add " + name);
  }
  for (const check of w.host.checks.values()) check.doneMs = w.now();
  await w.finishReviews();
  await w.until(async () => (await w.records()).every((c) => c.state === "ci"));
  const batch = w.host.pulls.get(3)!;
  expect(w.host.checks.get(batch.head)!.doneMs).toBeGreaterThan(w.now());
  expect(await w.landing("fleetd")).toEqual({ [w.host.repo]: "fleetd" });
  await w.until(async () => (await w.records()).every((c) => c.state === "merged"));
  const main = await w.host.tip("main");
  expect(batch.mergedSha).toBe(main);
  expect((await w.records()).map((c) => [changeLabel(c.prNumber), c.mergedSha])).toEqual([["#1", main], ["#2", main]]);
  expect(await w.host.git("rev-list", start + "..main")).toBe(main!);
  expect(await w.host.git("diff", "--name-only", start, "main")).toBe("a\nb");
});

trainCase("a direct change under check stays direct after switching back to pull requests", async (w, start) => {
  expect(await w.landing("fleetd")).toEqual({ [w.host.repo]: "fleetd" });
  await w.write("agent-a", { a: "one\n" });
  const id = await w.ready("agent-a", "Add a");
  await w.until(async () => (await w.change(id)).state === "ci");
  const pending = await w.change(id);
  await w.write("agent-b", { b: "two\n" });
  expect(await w.landing("pull_requests")).toEqual({ [w.host.repo]: "pull_requests" });
  expect(await w.ready("agent-a", "Add a")).toBe(id);
  const next = await w.ready("agent-b", "Add b");
  await w.until(async () => (await w.change(id)).state === "merged" && (await w.change(next)).state === "merged");
  const done = await w.change(id);
  expect(done.prNumber).toBe(pending.prNumber);
  expect(done.mergedSha).toBe(pending.headSha);
  await checkDirect(w, done);
  const pr = await w.change(next);
  expect(changeLabel(pr.prNumber)).toBe("#1");
  expect(w.host.pulls.size).toBe(1);
  expect(w.host.pulls.get(1)?.mergedSha).toBe(pr.mergedSha);
  expect(await w.host.git("rev-list", "--reverse", start + "..main")).toBe(done.mergedSha + "\n" + pr.mergedSha);
  expect(await w.host.git("diff", "--name-only", start, "main")).toBe("a\nb");
});

for (const direct of [true, false]) {
  const label = direct ? "C1" : "#1";
  trainCase(`a withdrawn ${label} keeps its number and landing method on resubmission after a flip`, async (w, start) => {
    const repo = w.host.repo;
    const client = await w.admin();
    if (direct) await w.landing("fleetd");
    const tip = await w.write("agent-a", { a: "one\n" });
    const first = await w.ready("agent-a", "Add a");
    await w.until(async () => (await w.change(first)).state === "ci");
    const number = (await w.change(first)).prNumber;
    expect(changeLabel(number)).toBe(label);
    expect(await client.call<PrWithdrawOutput>("pr_withdraw", { repo, number })).toEqual({ ok: true });
    expect((await w.change(first)).state).toBe("abandoned");
    const how = direct ? "pull_requests" : "fleetd";
    expect(await w.landing(how)).toEqual({ [repo]: how });
    await w.write("agent-a", { a: "two\n" }, tip);
    const retry = await w.ready("agent-a", "Revise a");
    await w.until(async () => (await w.change(retry)).state === "merged");
    const done = await w.change(retry);
    expect(done.prNumber).toBe(number);
    expect(await w.host.git("rev-list", start + "..main")).toBe(done.mergedSha!);
    expect(await w.host.git("show", "main:a")).toBe("two");
    expect(w.host.pulls.size).toBe(direct ? 0 : 1);
    if (direct) await checkDirect(w, done);
    else expect(w.host.pulls.get(number)?.mergedSha).toBe(done.mergedSha);
  });
}

for (const action of ["hold", "close", "merge", "review"] as const) {
  trainCase(`a draft opened during checks stays part of the same change after a GitHub ${action}`, async (w, start) => {
    const repo = w.host.repo;
    expect(await w.landing("fleetd")).toEqual({ [repo]: "fleetd" });
    const client = await w.admin();
    const tip = await w.write("agent-a", { a: "one\n" });
    const id = await w.ready("agent-a", "Add a");
    await w.until(async () => (await w.change(id)).state === "ci");
    const number = (await w.change(id)).prNumber;
    const url = prUrl(repo, 1);
    const open = () => client.call<PrOpenOnHostOutput>("pr_open_on_host", { repo, number });
    expect(await open()).toEqual({ url });
    expect(await open()).toEqual({ url });
    const draft = w.host.pulls.get(1)!;
    expect(draft).toMatchObject({ branch: "agent-a", draft: true, head: tip, closed: false });
    expect(draft.body).toContain("C1");
    expect(draft.body).toContain("merge in fleetd");
    expect(await w.enqueuePr(1)).toBe(id);
    const get = () => client.call<PrGetOutput>("pr_get", { repo, number: 1 });
    expect((await get()).pr).toMatchObject({ number, hostPr: { number: 1, url } });

    if (action === "merge") {
      const sha = await w.mergeOutside(1);
      await w.until(async () => (await w.change(id)).state === "merged");
      expect((await w.change(id)).mergedSha).toBe(sha);
      expect(w.host.landedAt.size).toBe(0);
    } else if (action === "review") {
      const by = { author: { login: "sam" }, authorAssociation: "MEMBER", url };
      const review = { ...by, databaseId: 1, state: "CHANGES_REQUESTED", body: "Please revise" };
      const comment = { ...by, databaseId: 2, body: "Use two here" };
      const thread = { isResolved: false, path: "a", line: 1, comments: { nodes: [comment] } };
      w.host.github.people = async (_s, _t, _r, numbers) => ({
        repository: numbers.includes(1) ? { p1: { reviews: { nodes: [review] }, reviewThreads: { nodes: [thread] } } } : {},
      });
      // Give the train a full review poll before the landing check finishes.
      w.host.checks.get((await w.change(id)).headSha)!.doneMs = w.now() + 120_000;
      await w.pass(5 * 60_000);
      expect(await w.host.tip("main")).toBe(start);
      expect((await w.change(id)).state).toBe("reviewing");
      const message = w.told.join("\n");
      expect(message).toContain("Please revise");
      expect(message).toContain("Use two here");
      expect(message).toContain(`gh pr comment ${draft.number} --repo ${repo}`);
      expect(message).toContain(`gh api repos/${repo}/pulls/${draft.number}/comments/2/replies`);
      const next = await w.write("agent-a", { a: "two\n" }, tip);
      review.state = "APPROVED";
      await w.pass(5 * 60_000);
      expect(await w.host.tip("main")).toBe(start);
      thread.isResolved = true;
      await w.until(async () => (await w.change(id)).state === "merged" && draft.closed);
      expect(draft.head).toBe(next);
      await checkDirect(w, await w.change(id));
    } else {
      if (action === "hold") draft.labels.add("hold");
      else Object.assign(draft, { closed: true, closedMs: w.now() });
      await w.pass(5 * 60_000);
      expect(await w.host.tip("main")).toBe(start);
      const held = await get();
      expect(held.pr.hold).toBeDefined();
      if (action === "close") expect(held.pr.hold?.why).toBe("#1 was closed on GitHub");
      expect(await client.call<PrHoldOutput>("pr_hold", { repo, number, hold: false })).toEqual({ ok: true });
      await w.until(async () => (await w.change(id)).state === "merged" && draft.closed);
      const done = await w.change(id);
      await checkDirect(w, done);
      if (action === "hold") expect(draft.closeNote).toBe("Landed as " + done.mergedSha);
    }
    const main = await w.host.tip("main");
    expect(await w.host.git("rev-list", start + "..main")).toBe(main!);
    expect(await w.host.git("show", "main:a")).toBe(action === "review" ? "two" : "one");
    expect(w.host.pulls.size).toBe(1);
    expect((await w.records()).map((c) => [changeLabel(c.prNumber), c.mergedSha])).toEqual([["C1", main]]);
    expect(await get()).toMatchObject({ pr: { number, state: "merged" }, record: { landed: { sha: main } } });
  });
}

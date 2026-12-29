import { expect } from "bun:test";
import type { CheckRun, CommitStatus } from "fleetd/hub/train/checks";
import { CHECKS_START_WAIT_MS } from "fleetd/hub/train/notes";
import { GithubUnavailable, type HeadRun } from "../../src/train/host.ts";
import { setup, CI_WORKFLOW, actionsRun, batchPr, change, db, deploysOnly, hubOf, moves, ownTest, pr, readyTogether, reviewed, run, setRules, settle, sha, squashes } from "./merge_kit.ts";

setup();

ownTest("a repo with no CI at all (no workflow, no required check, no CI ever on its default branch, a Pages run of GitHub's own): a reviewed PR merges, and the lead hears why", async ({ a }) => {
  const h = hubOf(a);
  h.workflowFiles = [];
  h.history = [sha("d", 1), sha("d", 2)];
  h.runs.set(sha("d", 2), [run("fleetd/train", "success")]);
  // GitHub Pages ("Deploy from a branch") leaves GitHub Actions' own run on the default branch, with no workflow file:
  // not CI that ever reports on a PR.
  h.runs.set(sha("d", 1), [{ ...run("pages build and deployment", "success"), app: { slug: "github-actions" }, html_url: "https://github.com/acme/web/actions/runs/9/job/1" } as CheckRun]);
  // The default branch is the one the watch keeps.
  await db.admin`insert into train_main_ci (team_id, repo, base) values (${a}, 'acme/web', 'main') on conflict (team_id, repo) do update set base = 'main'`;
  try {
    pr(a, 40);
    const id = await reviewed(a, 40);
    await settle(a);
    await settle(a);
    expect(await change(a, id)).toMatchObject({ state: "merged", headSha: sha("a", 40) });
    expect(h.merges.at(-1)).toBe(`#40 at ${sha("a", 40)}`);
    const woken = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${a}`;
    expect(woken.some((w) => w.text.includes("PR #40 in acme/web merged on its review alone: no CI runs on it."))).toBe(true);
  } finally {
    h.workflowFiles = [CI_WORKFLOW];
    h.history = [];
    h.runs.delete(sha("d", 1));
    h.runs.delete(sha("d", 2));
  }
});

ownTest("a PR that adds the repo's first workflow waits for that workflow's run, never merged on its review alone", async ({ a }) => {
  const h = hubOf(a);
  h.workflowFiles = [];
  await db.admin`insert into train_main_ci (team_id, repo, base) values (${a}, 'acme/web', 'main') on conflict (team_id, repo) do update set base = 'main'`;
  // The base has no workflow; the PR's head brings one.
  h.workflowsAt.set(sha("a", 46), [CI_WORKFLOW]);
  try {
    pr(a, 46);
    const id = await reviewed(a, 46);
    await settle(a);
    await settle(a);
    expect((await change(a, id)).state).toBe("ci");
    expect(h.merges).toEqual([]);
    // Its run reports green: then it merges, on CI.
    h.runs.set(sha("a", 46), [run("test", "success")]);
    await settle(a);
    await settle(a);
    expect((await change(a, id)).state).toBe("merged");
  } finally {
    h.workflowFiles = [CI_WORKFLOW];
    h.workflowsAt.clear();
    h.runs.delete(sha("a", 46));
  }
});

// When a repo's workflows run on no PR, the current PR must not stay stuck in CI with no check while
// approved PRs behind it wait.
ownTest("a repo whose workflows run on no PR: the current PR merges on its review alone, and the next goes", async ({ a }) => {
  const h = await deploysOnly(a);
  pr(a, 2);
  pr(a, 8);
  const first = await reviewed(a, 2);
  const next = await reviewed(a, 8);
  for (let i = 0; i < 3; i++) await settle(a);
  expect(await change(a, first)).toMatchObject({ state: "merged" });
  expect(await change(a, next)).toMatchObject({ state: "merged" });
  expect(h.merges).toEqual([`#2 at ${sha("a", 2)}`, `#8 at ${sha("a", 8)}`]);
});

/** A repo whose only other provider, Vercel, is gone, with PR 2 just reviewed. */
async function goneVercel(a: string, time: { ms: number }) {
  const h = await deploysOnly(a);
  const vercel = (n: number): CommitStatus[] => [{ context: "Vercel", state: "success", target_url: "https://vercel.com/acme/web/1", updated_at: new Date(time.ms - n * 60_000).toISOString() }];
  // It reported on main three hours ago, on another PR two hours ago, and not on a third, pushed an hour ago.
  h.others.set(sha("d", 1), vercel(180));
  h.pushes.set(sha("d", 1), time.ms - 181 * 60_000);
  pr(a, 11, { created_at: new Date(time.ms - 121 * 60_000).toISOString() });
  pr(a, 12, { created_at: new Date(time.ms - 60 * 60_000).toISOString() });
  h.others.set(sha("a", 11), vercel(120));
  h.pushes.set(sha("a", 11), time.ms - 121 * 60_000);
  h.pushes.set(sha("a", 12), time.ms - 60 * 60_000);
  pr(a, 2, { created_at: new Date(time.ms).toISOString() });
  h.pushes.set(sha("a", 2), time.ms);
  const id = await reviewed(a, 2);
  return { h, id, vercel };
}

ownTest("a repo whose only other provider is gone: the PR merges on its review alone once it was silent on its head for 15 minutes too, and its status and the lead's one note name it", async ({ a, time }) => {
  const { h, id } = await goneVercel(a, time);
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  time.ms += CHECKS_START_WAIT_MS;
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("merged");
  const gone = `no longer waits for Vercel (vercel.com), last seen on ${sha("a", 11).slice(0, 12)}`;
  const told = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${a} and trigger ->> 'text' like '%merged on its review alone: no CI runs on it%'`;
  expect(told.map((t) => t.text.includes(`The train ${gone}.`))).toEqual([true]);
  expect(h.statusText.get(sha("a", 2))).toBe(`reviewed; ${gone}`);
});

for (const late of ["failure", "failed read"]) ownTest(`a ${late} on the head while the other commits are read for the last time keeps a PR whose provider was gone from merging on its review alone`, async ({ a, time }) => {
  const { h, id, vercel } = await goneVercel(a, time);
  for (let i = 0; i < 2; i++) await settle(a);
  time.ms += CHECKS_START_WAIT_MS;
  // PR 12's silent head is read twice: by what may be kept for ten minutes, then afresh for the merge.
  let [reads, unread] = [0, late === "failed read"];
  h.onChecks = (head) => {
    if (head === sha("a", 12)) reads++;
    if (reads < 2) return;
    if (late === "failure") h.others.set(sha("a", 2), [{ ...vercel(0)[0]!, state: "failure" }]);
    else if (head === sha("a", 2) && unread) throw new Error("GitHub gave no answer");
  };
  for (let i = 0; i < 2; i++) await settle(a);
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(h.merges).toEqual([]);
  expect(h.statusText.get(sha("a", 2)) ?? "").not.toContain("reviewed;");
  expect((await change(a, id)).state).toBe(late === "failure" ? "ci_failed" : "ci");
  if (late === "failure") return;
  unread = false;
  for (let i = 0; i < 3; i++) await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

for (const then of ["the train", "a person"]) ownTest(`GitHub refuses a PR whose provider was gone until its check reports, and it does: ${then} merges it as one with CI`, async ({ a, time }) => {
  const { h, id, vercel } = await goneVercel(a, time);
  h.refuse.set(2, 'Required status check "Vercel" is expected.');
  await settle(a);
  time.ms += CHECKS_START_WAIT_MS;
  for (let i = 0; i < 2; i++) await settle(a);
  expect(h.tried).toBe(1);
  expect(h.statusText.get(sha("a", 2))).toContain("reviewed; no longer waits for Vercel");
  h.others.set(sha("a", 2), vercel(0));
  h.refuse.clear();
  if (then === "a person") h.pulls.set(2, { ...h.pulls.get(2)!, state: "closed", merged: true, merge_commit_sha: sha("c", 2) });
  time.ms += CHECKS_START_WAIT_MS;
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("merged");
  if (then === "the train") expect(h.statusText.get(sha("a", 2))).toStartWith("CI green on this head");
  expect(await db.admin`select 1 from lead_triggers where team_id = ${a} and trigger ->> 'text' like '%merged on its review alone%'`).toHaveLength(0);
});

ownTest("a PR whose provider was gone, its merge unanswered by GitHub, isn't merged before its checks are read again", async ({ a, time }) => {
  const { h, id, vercel } = await goneVercel(a, time);
  let asked = 0;
  h.onMerge = () => {
    asked++;
    if (asked > 1) return;
    h.others.set(sha("a", 2), [{ ...vercel(0)[0]!, state: "failure" }]);
    throw new GithubUnavailable("GitHub didn't answer (502)");
  };
  await settle(a);
  time.ms += CHECKS_START_WAIT_MS;
  for (let i = 0; i < 4; i++) await settle(a).catch(() => time.ms += 60_000);
  expect(asked).toBe(1);
  expect(h.merges).toEqual([]);
  expect((await change(a, id)).state).toBe("ci_failed");
});

ownTest("an organization's required workflow is waited for until it passed: another app's green check, or a run of the repo's own of its path, isn't it", async ({ a }) => {
  const h = await deploysOnly(a);
  h.orgWorkflow = ".github/workflows/org.yml";
  pr(a, 2);
  const id = await reviewed(a, 2);
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  h.runs.set(sha("a", 2), [run("preview", "success")]);
  for (let i = 0; i < 2; i++) await settle(a);
  const ran = (id: number, conclusion: string | null, required: boolean): HeadRun => ({
    id, event: "pull_request", workflow_id: required ? 9 : 8, path: h.orgWorkflow, status: conclusion === null ? "in_progress" : "completed", conclusion,
    workflow_url: `https://api.github.com/repos/acme/web/actions/${required ? "required_workflows" : "workflows"}/9`,
  });
  h.headRuns.set(sha("a", 2), [ran(1, "success", false)]);
  for (let i = 0; i < 2; i++) await settle(a);
  h.headRuns.set(sha("a", 2), [ran(1, "success", false), ran(2, null, true)]);
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  expect(h.tried).toBe(0);
  h.headRuns.set(sha("a", 2), [ran(1, "success", false), ran(2, "success", true)]);
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

ownTest("GitHub refusing a merge for a required workflow that hasn't reported yet is waited out, no failed try", async ({ a, time }) => {
  const h = hubOf(a);
  pr(a, 3);
  const id = await reviewed(a, 3);
  h.runs.set(sha("a", 3), [run("check", "success")]);
  h.refuse.set(3, 'Required workflow "ci" is expected.');
  for (let i = 0; i < 6; i++) {
    time.ms += 60_000;
    await settle(a);
  }
  expect(h.tried).toBeGreaterThan(2);
  expect(await change(a, id)).toMatchObject({ state: "ci", lastError: expect.stringContaining("the train waits for those checks") });
  h.refuse.delete(3);
  for (let i = 0; i < 6 && (await change(a, id)).state !== "merged"; i++) {
    time.ms += 5 * 60_000;
    await settle(a);
  }
  expect((await change(a, id)).state).toBe("merged");
});

ownTest("a fast check the base gained since its file was last read holds a PR nothing reported on", async ({ a }) => {
  const h = await deploysOnly(a);
  pr(a, 4, { labels: [{ name: "hold" }] });
  const id = await reviewed(a, 4);
  await settle(a);
  const [kept] = await db.admin<{ state: string }[]>`select state from train_files where team_id = ${a} and path = '.fleetd/train.json'`;
  expect(kept?.state).toBe("none");
  h.file = { text: JSON.stringify({ fastChecks: ["smoke"] }) };
  h.pulls.set(4, { ...h.pulls.get(4)!, labels: [] });
  for (let i = 0; i < 3; i++) await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  expect(h.merges).toEqual([]);
  h.runs.set(sha("a", 4), [run("smoke", "success")]);
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

ownTest("rulesets that name only the train's own check, the base's classic protection unread: a PR nothing reported on waits", async ({ a }) => {
  const h = await deploysOnly(a);
  h.required = ["fleetd/train"];
  h.protectionUnread = true;
  pr(a, 5);
  const id = await reviewed(a, 5);
  for (let i = 0; i < 3; i++) await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  expect(h.tried).toBe(0);
  h.protectionUnread = false;
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

ownTest("a green status alone cannot stand in for a workflow while classic protection is unread", async ({ a }) => {
  const h = hubOf(a);
  h.protectionUnread = true;
  pr(a, 6);
  h.others.set(sha("a", 6), [{ context: "preview", state: "success" }]);
  const id = await reviewed(a, 6);
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  expect(h.tried).toBe(0);
  h.required = ["preview"];
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

ownTest("a ruleset's check passed, the base's classic protection unread: every other check on the head is waited for, and the ruleset's too", async ({ a }) => {
  const h = hubOf(a);
  h.required = ["smoke"];
  h.protectionUnread = true;
  pr(a, 6);
  const id = await reviewed(a, 6);
  const waits = async (...runs: CheckRun[]) => {
    h.runs.set(sha("a", 6), runs);
    for (let i = 0; i < 2; i++) await settle(a);
    expect((await change(a, id)).state).toBe("ci");
    expect(h.tried).toBe(0);
  };
  await waits(run("preview", "success"));
  await waits(run("smoke", "success"), { ...run("integration", "success"), status: "in_progress", conclusion: null });
  h.runs.set(sha("a", 6), [run("smoke", "success"), run("integration", "success")]);
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

/** CI on pushes to the PRs' own branches (`b32`…) alone: none ever runs on a batch's. */
const OWN_BRANCHES: [string, string] = [".github/workflows/ci.yml", "on:\n  push:\n    branches: ['b*']\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"];
for (const required of [[], ["check"]]) {
  ownTest(`a batch no CI runs on, its PRs' own branches alone having some, sends each PR alone at once${required.length > 0 ? ", the base requiring that check" : ""}`, async ({ a }) => {
    const h = await deploysOnly(a);
    h.workflowFiles = [OWN_BRANCHES];
    h.required = required;
    squashes(a);
    const ids = await readyTogether(a, [32, 33]);
    for (const n of [32, 33]) h.runs.set(sha("a", n), [actionsRun("check")]);
    for (let i = 0; i < 4; i++) await settle(a);
    for (const id of ids) expect((await change(a, id)).state).toBe("merged");
    const batch = batchPr(h);
    expect(h.merges).toEqual([`#32 at ${sha("a", 32)}`, `#33 at ${sha("a", 33)}`]);
    expect((await moves(a, ids[0]!)).filter((m) => m.includes(`batch #${batch}'s CI never runs on its branch; each of its PRs goes alone`))).toHaveLength(1);
  });
}

ownTest("a green PR doesn't wait for the batch behind it when no CI runs on that one", async ({ a, time }) => {
  const h = await deploysOnly(a);
  h.workflowFiles = [OWN_BRANCHES];
  squashes(a);
  pr(a, 31);
  const lead = await reviewed(a, 31);
  h.runs.set(sha("a", 31), [{ ...actionsRun("check"), status: "in_progress", conclusion: null }]);
  await settle(a);
  expect((await change(a, lead)).state).toBe("ci");
  const behind = await readyTogether(a, [32, 33]);
  for (const n of [32, 33]) h.runs.set(sha("a", n), [actionsRun("check")]);
  await settle(a);
  const follower = batchPr(h);
  for (const id of behind) expect((await change(a, id)).state).toBe("ci");
  time.ms += 10 * 60_000;
  h.runs.set(sha("a", 31), [actionsRun("check")]);
  await settle(a);
  expect((await change(a, lead)).state).toBe("merged");
  expect((await moves(a, behind[0]!)).some((m) => m.includes(`batch #${follower}'s CI never runs on its branch`))).toBe(true);
  for (let i = 0; i < 4; i++) await settle(a);
  for (const id of behind) expect((await change(a, id)).state).toBe("merged");
});

ownTest("a base that requires a person's approval: the PR waits for it, the lead hears once, and it merges once approved", async ({ a }) => {
  pr(a, 14);
  const h = hubOf(a);
  setRules(a, true);
  h.decisions.set(14, "REVIEW_REQUIRED");
  h.runs.set(sha("a", 14), [run("check", "success")]);
  const id = await reviewed(a, 14);
  await db.admin`delete from lead_triggers where team_id = ${a}`;
  await settle(a);
  await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: "held: waiting for a person's approval on GitHub; the train merges it once it is approved" });
  const told = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${a}`;
  expect(told.filter((w) => w.text.includes("waiting for a person's approval on GitHub, which its base requires"))).toHaveLength(1);
  expect(h.merges.filter((m) => m.startsWith("#14"))).toEqual([]);
  // Approved, its CI still running: in CI, it no longer reads as waiting for an approval.
  h.decisions.set(14, "APPROVED");
  h.runs.set(sha("a", 14), [run("check", null)]);
  await settle(a);
  const inCi = await change(a, id);
  expect(inCi.state).toBe("ci");
  expect(inCi.lastError).toBeUndefined();
  h.runs.set(sha("a", 14), [run("check", "success")]);
  await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

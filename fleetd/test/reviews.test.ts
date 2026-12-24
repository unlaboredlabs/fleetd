// Train review lifecycle, failure escalation and rebase carry.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { PromptSet } from "../src/hub/prompts/set.ts";
import { reviewPrompt } from "../src/hub/reviews/rules.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import { renderTaskPrompt } from "../src/hub/tasks/render.ts";
import type { TaskPorts } from "../src/hub/tasks/ports.ts";
import { BenchTrain } from "../src/hub/train/bench.ts";
import type { Task } from "../src/shared/contracts.ts";
import { tasksKit } from "./tasks-kit.ts";
import { Kit, PROJECT, WS } from "./train_kit.ts";

// The train's kit merges and pushes through a real git origin, a git process each: a loaded machine (CI, or a busy
// devbox) takes longer than bun's 5 s default.
setDefaultTimeout(30_000);

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});

function lab() {
  const k = new Kit();
  kits.push(k);
  const reviews = withReviews(k.train, k.host);
  /** The reviewer records a verdict on the head it reviewed: the row `fleetd review verdict` writes, and its event. */
  const verdict = async (taskId: string, sha: string, blocking: number, summary = "looks fine") => {
    k.db.conn
      .query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, NULL, ?, ?, 0, ?)")
      .run(taskId, sha, blocking, JSON.stringify({ taskId, prHeadSha: sha, blocking, nonBlocking: 1, summary, findings: [] }));
    await reviews.handle({ seq: 0, eventType: "review.verdict", data: { taskId, prHeadSha: sha, blocking, nonBlocking: 1 } });
  };
  const ended = async (taskId: string, tail: string, how = "completed") => {
    const t = k.host.tasks.get(taskId)!;
    t.state = how === "completed" ? "done" : how;
    t.resultTail = tail;
    await reviews.handle({ seq: 0, eventType: `task.${how}`, data: { taskId } });
  };
  return { k, reviews, verdict, ended };
}

test("a PR blocked by findings starts a fresh review when main is merged into it with the same patch id, and only verified unchanged rebases carry approval", async () => {
  const { k, reviews } = lab();
  const report = async (taskId: string, sha: string, findings: unknown[], resolved?: { id: string; status: "fixed" | "open"; why?: string }[]) => {
    const blocking = findings.filter((f) => (f as { severity?: string }).severity === "blocking").length;
    const nonBlocking = findings.length - blocking;
    k.db.conn
      .query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, NULL, ?, ?, 0, ?)")
      .run(taskId, sha, blocking, JSON.stringify({ taskId, prHeadSha: sha, blocking, nonBlocking, summary: "checked", findings, ...(resolved ? { resolved } : {}) }));
    await reviews.handle({ seq: 0, eventType: "review.verdict", data: { taskId, prHeadSha: sha, blocking, nonBlocking } });
  };

  // 1. Blocked PR whose head moves via update-branch (main merged in, same patch id) gets a fresh review of the new head.
  k.pr(15, "fleetd/T15-a", { "a.md": "a\n" });
  const c1 = await k.enqueue(15);
  expect(k.host.spawns.length).toBe(1);
  await report("T50", c1.headSha, [
    { severity: "blocking", path: "a.md", line: 1, claim: "a.md:1 leaks the key", repro: { command: "bun test", output: "fail" } },
  ]);
  expect(k.change(15).state).toBe("reviewing");
  expect((await reviews.again(k.change(15))).kind).toBe("blocked");

  // Fix lands on main, then GitHub's update-branch merges main into PR #15: new head sha, identical patch id.
  k.commitMain({ "fix-on-main.md": "fixed\n" });
  expect(await k.train.github.updateBranch("acme/storefront", 15, false)).toBe("rebased");
  const head2 = (await k.train.github.pull("acme/storefront", 15)).head.sha.toLowerCase();
  expect(head2).not.toBe(c1.headSha);
  expect(await k.train.github.patchId("acme/storefront", "main", head2)).toBe(c1.patchId!);

  await k.train.step("acme/storefront");
  expect(k.change(15).headSha).toBe(head2);
  expect(k.host.spawns.length).toBe(2);
  expect(k.host.spawns[1]!.prompt).toContain(head2);
  expect(k.host.spawns[1]!.prompt).toContain("M1:");

  await report("T51", head2, [], [{ id: "M1", status: "fixed", why: "fixed on main" }]);
  expect(k.change(15).state).toBe("ready");
  await k.settle();
  expect(k.change(15).state).toBe("merged");

  // 2. In-flight verdicts cannot carry. A completed review can carry after comparing the diff.
  k.pr(16, "fleetd/T16-b", { "b.md": "b\n" });
  const c2 = await k.enqueue(16);
  const spawnsAfterPr16 = k.host.spawns.length;
  k.commitMain({ "other-main-1.md": "m1\n" });
  expect(await k.train.github.updateBranch("acme/storefront", 16, false)).toBe("rebased");
  const inFlightHead2 = (await k.train.github.pull("acme/storefront", 16)).head.sha.toLowerCase();
  expect(inFlightHead2).not.toBe(c2.headSha);
  expect(await k.train.github.patchId("acme/storefront", "main", inFlightHead2)).toBe(c2.patchId!);

  await k.train.step("acme/storefront");
  expect(k.change(16).headSha).toBe(inFlightHead2);
  expect(k.host.spawns.length).toBe(spawnsAfterPr16 + 1);

  // Clean verdict approves PR #16; another main merge on the ready PR also keeps patch-id dedupe and merges without re-review.
  await report("T52", c2.headSha, []);
  expect(k.change(16).state).toBe("reviewing"); // a late result on the old head is not the new review
  expect(k.host.spawns).toHaveLength(spawnsAfterPr16 + 1);
  await report("T53", inFlightHead2, []);
  expect(k.change(16).state).toBe("ready");
  k.commitMain({ "other-main-2.md": "m2\n" });
  expect(await k.train.github.updateBranch("acme/storefront", 16, false)).toBe("rebased");
  const readyHead3 = (await k.train.github.pull("acme/storefront", 16)).head.sha.toLowerCase();
  expect(readyHead3).not.toBe(inFlightHead2);
  expect(await k.train.github.patchId("acme/storefront", "main", readyHead3)).toBe(c2.patchId!);

  await k.settle();
  expect(k.host.spawns.length).toBe(spawnsAfterPr16 + 1);
  expect(k.change(16).state).toBe("merged");
});

test("review prompt switches to no-CI test rules only when no CI runs, keeping today's text when CI runs or can't be read", async () => {
  const defaults = PromptSet.defaults();

  // 1. Repo with CI: reviewer prompt stays to the letter identical to today's default.
  {
    const { k } = lab();
    k.pr(21, "fleetd/T21-ci", { "a.ts": "export const a = 1;\n" });
    const c = await k.enqueue(21);
    expect(k.host.spawns).toHaveLength(1);
    const expected = reviewPrompt(defaults, c, undefined, "", undefined);
    expect(k.host.spawns[0]!.prompt).toBe(expected);
    expect(k.host.spawns[0]!.prompt).toContain("are its job and never a finding of yours");
    expect(k.host.spawns[0]!.prompt).toContain("Where CI runs on this pull request");
  }

  // 2. Repo with no CI: replaces the CI sentences with instructions to find and run dependent tests and block on regressions,
  // including on round 2+ (`review.delta`) after a fix push.
  {
    const { k, reviews } = lab();
    k.gh.noCi = true;
    k.pr(22, "fleetd/T22-noci", { "b.ts": "export const b = 2;\n" });
    const c = await k.enqueue(22);
    expect(k.host.spawns).toHaveLength(1);
    const prompt = k.host.spawns[0]!.prompt;
    expect(prompt).toBe(reviewPrompt(defaults, c, undefined, "", undefined, { noCi: true }));
    expect(prompt).not.toContain("are its job and never a finding of yours");
    expect(prompt).not.toContain("Where CI runs on this pull request");
    expect(prompt).toContain("nothing else runs this repo's tests");
    expect(prompt).toContain("not only the test file beside the change");
    expect(prompt).toContain("passes on the base, fails on this head");
    expect(prompt).toContain("a test that already failed on the base never blocks");
    expect(prompt).toContain("if those tests can't run, say why in your summary");

    // Round 2 after a blocking finding + fix push: `review.delta` must also carry the no-CI rule.
    const t1 = "T50";
    k.db.conn
      .query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, NULL, ?, 1, 0, ?)")
      .run(
        t1,
        c.headSha,
        JSON.stringify({
          taskId: t1,
          prHeadSha: c.headSha,
          blocking: 1,
          nonBlocking: 0,
          summary: "breaks test",
          findings: [{ severity: "blocking", path: "b.ts", line: 1, claim: "breaks dependent test" }],
        }),
      );
    await reviews.handle({ seq: 0, eventType: "review.verdict", data: { taskId: t1, prHeadSha: c.headSha, blocking: 1, nonBlocking: 0 } });
    k.pr(22, "fleetd/T22-noci", { "b.ts": "export const b = 3;\n" });
    await k.train.step("acme/storefront");
    expect(k.host.spawns).toHaveLength(2);
    const round2 = k.host.spawns[1]!.prompt;
    expect(round2).toContain("No CI runs on this pull request, so also search for and run existing tests that depend on what changed since");
    // On a CI repo, round 2 keeps today's `review.delta` untouched.
    const ciRound2 = reviewPrompt(defaults, k.change(22), c.headSha, "", undefined);
    expect(ciRound2).not.toContain("No CI runs on this pull request");
    // A custom `review.delta` override still receives no-CI delta guidance.
    const customDelta = reviewPrompt(
      { render: (id) => (id === "review.delta" ? "Custom delta." : "Custom intro.") },
      k.change(22),
      c.headSha,
      "",
      undefined,
      { noCi: true },
    );
    expect(customDelta).toContain("Custom delta.");
    expect(customDelta).toContain("No CI runs on this pull request, so also search for and run existing tests that depend on what changed since");
  }

  // Offline Bench has no remote: its later rounds are never told to fetch.
  {
    const { k } = lab();
    k.pr(26, "fleetd/T26-bench", { "e.ts": "export const e = 5;\n" });
    const c = await k.enqueue(26);
    const bench = { match: () => undefined, base: "b".repeat(40) } as unknown as BenchTrain;
    const prompt = BenchTrain.prototype.review.call(bench, c, reviewPrompt(defaults, c, "a".repeat(40), "", undefined, { noCi: true }));
    expect(prompt).toContain("git range-diff");
    expect(prompt).not.toContain("git fetch");
    expect(prompt).not.toContain("gh pr diff");
  }

  // 3. CI can't be read (rules or workflows unreadable): never treated as no-CI; today's text stays to the letter.
  for (const unreadable of [["rules"], ["workflows"]] as const) {
    const { k } = lab();
    k.gh.noCi = true;
    k.gh.unreadable = [...unreadable];
    k.pr(23, "fleetd/T23-unread", { "c.ts": "export const c = 3;\n" });
    const c = await k.enqueue(23);
    expect(k.host.spawns).toHaveLength(1);
    expect(k.host.spawns[0]!.prompt).toBe(reviewPrompt(defaults, c, undefined, "", undefined));
  }

  // 4. Custom review.reviewer override that dropped the default CI sentences still gets the no-CI guidance.
  {
    const { k } = lab();
    k.gh.noCi = true;
    k.pr(24, "fleetd/T24-custom", { "d.ts": "export const d = 4;\n" });
    const c = await k.enqueue(24);
    const custom = { render: () => "Custom reviewer intro." };
    const rendered = reviewPrompt(custom, c, undefined, "", undefined, { noCi: true });
    expect(rendered).toContain("Custom reviewer intro.");
    expect(rendered).toContain("nothing else runs this repo's tests");
    expect(rendered).toContain("search the repo for who imports, calls, or references");
  }

  // 5. Writer prompt keeps today's text byte for byte when CI runs, and switches only when fleetd knows no CI runs.
  const writerTask = {
    taskId: "T25",
    projectRef: PROJECT,
    workstreamId: WS,
    kind: "write",
    title: "Fix thing",
    prompt: "Fix thing",
    state: "running",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    attempt: 1,
    resumes: 0,
  } as Task;
  const writerInput = {
    task: writerTask,
    projectTitle: "Storefront",
    decisions: [],
    elsewhere: [],
    memory: "",
    branch: "fleetd/T25-fix",
    baseBranch: "main",
  };
  const writerCi = renderTaskPrompt(defaults, writerInput);
  expect(writerCi.system).toContain("The full test suite is CI's work");
  expect(writerCi.system).not.toContain("No CI runs on this repo");
  const writerNoCi = renderTaskPrompt(defaults, { ...writerInput, noCi: true });
  expect(writerNoCi.system).not.toContain("The full test suite is CI's work");
  expect(writerNoCi.system).toContain("No CI runs on this repo, so nothing else runs its tests:");
  expect(writerNoCi.system).toContain("not only the test file beside the change");
  // Custom writer template without the default CI sentence still gets the no-CI rule appended.
  const customWriterSet = { render: () => "Intro\n## Rules\n- Custom rule." } as unknown as PromptSet;
  const customWriterNoCi = renderTaskPrompt(customWriterSet, { ...writerInput, noCi: true });
  expect(customWriterNoCi.system).toContain("- Custom rule.\n- No CI runs on this repo, so nothing else runs its tests:");

  // 6. Train.repoWithoutCi distinguishes CI, no-CI, deploy-only workflows, disabled workflows, external CI, and unreadable CI.
  {
    const { k } = lab();
    expect(await k.train.repoWithoutCi("acme/storefront", "main")).toBe(false);
  }
  {
    const { k } = lab();
    k.gh.noCi = true;
    expect(await k.train.repoWithoutCi("acme/storefront", "main")).toBe(true);
  }
  {
    const { k } = lab();
    k.gh.noCi = true;
    k.commitMain({ ".github/workflows/deploy.yml": "on:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps: []\n" });
    expect(await k.train.repoWithoutCi("acme/storefront", "main", "fleetd/T25-fix")).toBe(true);
  }
  {
    const { k } = lab();
    k.gh.workflowState = "disabled_manually";
    k.gh.runs = () => [];
    k.commitMain({ ".github/workflows/ci.yml": "on: [pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps: []\n" });
    expect(await k.train.repoWithoutCi("acme/storefront", "main", "fleetd/T25-fix")).toBe(true);
  }
  {
    const { k } = lab();
    k.gh.noCi = true;
    k.gh.mainProvider = [["ci/circleci", "success"]];
    expect(await k.train.repoWithoutCi("acme/storefront", "main")).toBe(false);
  }
  for (const unreadable of [["rules"], ["workflows"]] as const) {
    const { k } = lab();
    k.gh.noCi = true;
    k.gh.unreadable = [...unreadable];
    expect(await k.train.repoWithoutCi("acme/storefront", "main")).toBe(false);
  }

  // 7. TaskService.launch passes noCi to the writer prompt from repoWithoutCi (and keeps CI wording when false or throwing).
  {
    const tk = tasksKit();
    try {
      (tk.ports as TaskPorts).repoWithoutCi = async () => false;
      await tk.spawn("CI writer", "write");
      expect(tk.ports.launches[0]!.request.systemPrompt).toContain("The full test suite is CI's work");
      expect(tk.ports.launches[0]!.request.systemPrompt).not.toContain("No CI runs on this repo");

      (tk.ports as TaskPorts).repoWithoutCi = async () => true;
      await tk.spawn("No-CI writer", "write");
      expect(tk.ports.launches[1]!.request.systemPrompt).toContain("No CI runs on this repo, so nothing else runs its tests:");
      expect(tk.ports.launches[1]!.request.systemPrompt).not.toContain("The full test suite is CI's work");

      (tk.ports as TaskPorts).repoWithoutCi = async () => { throw new Error("offline"); };
      await tk.spawn("Unread writer", "write");
      expect(tk.ports.launches[2]!.request.systemPrompt).toContain("The full test suite is CI's work");
    } finally {
      tk.hub.db.close();
    }
  }
});

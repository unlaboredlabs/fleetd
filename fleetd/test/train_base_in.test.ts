// A PR's review and its final checks side by side: the train takes main into a branch behind it as the PR joins, and at
// each push by its writer, before its reviewer starts (src/hub/train/base_in.ts). The reviewer reads the commit whose
// checks run, and it lands when both are done, with no second round. GitHub is the kit's stand-in over a real git origin.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BASE_IN_MS } from "../src/hub/train/base_in.ts";
import { needsPrLabels } from "../src/hub/train/pr_workflows.ts";
import type { GhRunner } from "../src/hub/train/gh.ts";
import { PromptSet } from "../src/hub/prompts/set.ts";
import type { MergeMode } from "../src/shared/contracts.ts";
import { git, gitOut, job, Kit, PROJECT, REPO } from "./train_kit.ts";

setDefaultTimeout(60_000);
let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});

const MINUTE = 60_000;
type Ci = "success" | "failure";
/** The kit with a review that ends when a test says, on the head it was given (`reviewed`), and checks that do too. */
type World = { k: Kit; done: Map<string, Ci>; reviews: Map<number, "clean" | "blocked">; reviewed: string[]; asked: Set<string> };

function world(mode: MergeMode = "verify_after", wrap?: (gh: Kit["gh"]) => GhRunner): World {
  const k = new Kit({}, wrap);
  kits.push(k);
  k.host.mode = mode;
  k.gh.upToDate = false;
  k.gh.required = ["ci"];
  const w: World = { k, done: new Map(), reviews: new Map(), reviewed: [], asked: new Set() };
  k.gh.runs = (at) => {
    const sha = /^[0-9a-f]{40}$/.test(at) ? at : gitOut(k.origin, ["rev-parse", at])!;
    w.asked.add(sha);
    // Main's own checks pass; a PR's run until the test ends them.
    const end = w.done.get(sha) ?? (gitOut(k.origin, ["merge-base", "--is-ancestor", sha, "main"]) !== undefined ? "success" : undefined);
    return [{ id: 1, name: "ci", status: end ? "completed" : "in_progress", conclusion: end ?? null, started_at: "2026-10-17T09:00:00Z", completed_at: end ? "2026-10-17T09:00:00Z" : null, html_url: `https://github.com/${REPO}/actions/runs/1/job/1` }];
  };
  // The bot asks for a verdict on the patch: the one given counts for that patch alone.
  const passed = new Map<string, "clean" | "blocked">();
  k.gate.review = async (c) => {
    const key = `${c.prNumber} ${c.patchId}`;
    const said = w.reviews.get(c.prNumber);
    if (said) {
      passed.set(key, said);
      w.reviews.delete(c.prNumber);
    } else if (!passed.has(key) && w.reviewed.at(-1) !== `#${c.prNumber} ${c.headSha}`) w.reviewed.push(`#${c.prNumber} ${c.headSha}`);
    const now = passed.get(key);
    if (now === "blocked") return { kind: "blocked" };
    return now ? { kind: "ready", reviews: [{ taskId: "T9", prHeadSha: c.headSha, patchId: c.patchId!, blocking: 0, nonBlocking: 0 }] } : { kind: "pending" };
  };
  return w;
}
const head = (w: World, n: number) => gitOut(w.k.origin, ["rev-parse", w.k.gh.pulls.get(n)!.branch])!;
const main = (w: World) => gitOut(w.k.origin, ["rev-parse", "main"])!;
/** What the train did to the PRs: its updates and merges, in order. */
const log = (w: World) => w.k.gh.log.filter((l) => /^(rebase|update|merge) #/.test(l)).map((l) => l.match(/^\w+ #\d+/)![0]);
/** PR `n` opened from a main that has moved on since. */
function behind(w: World, n: number, extra = {}): void {
  w.k.pr(n, `fleetd/T${n}-a`, { [`f${n}.txt`]: `${n}\n` }, extra);
  w.k.commitMain({ [`old${n}.txt`]: "old\n" });
}
/** The writer's own clone pushes `files` to PR `n`'s branch from `from`; false where git refuses it. */
function push(w: World, n: number, files: Record<string, string>, from?: string): boolean {
  const { k } = w;
  const branch = k.gh.pulls.get(n)!.branch;
  git(k.clone, ["fetch", "-q", "origin"]);
  git(k.clone, ["checkout", "-q", "-B", branch, from ?? `origin/${branch}`]);
  for (const [path, text] of Object.entries(files)) writeFileSync(join(k.clone, path), text);
  git(k.clone, ["add", "-A"]);
  git(k.clone, ["commit", "-q", "-m", `more of ${n}`]);
  return gitOut(k.clone, ["push", "-q", "origin", `${branch}:${branch}`]) !== undefined;
}
/** Passes of the train, with what each took side by side; a PR whose checks still run keeps its place. */
async function passes(w: World, train = w.k.train, n = 4): Promise<void> {
  for (let i = 0; i < n; i++) {
    w.k.clock.ms += 10_000;
    await train.step(REPO);
    await train.lanes.idle();
  }
}

test("the train waits to label before updating if workflows read labels or their behavior is unknown", () => {
  const needs = (job: string) => needsPrLabels([["ci.yml", `on: pull_request\njobs:\n  ci:\n    ${job}\n`]], []);
  for (const expression of [
    "contains(GitHub.Event.Pull_Request.Labels.*.name, vars.TRAIN_LABEL)",
    "github [ 'event' ] . pull_request [ 'labels' ]",
    "github.event.label.name",
    "github.event.pull_request[vars.FIELD]",
    "toJSON(github.event.pull_request)",
    "toJson( github.event )",
    "TOJSON(github)",
  ]) expect(needs(`if: ${expression}`)).toBe(true);
  expect(needs("uses: owner/repo/.github/workflows/check.yml@main")).toBe(true);
  expect(needs(`steps: [{run: 'jq ".pull_request.labels" "$GITHUB_EVENT_PATH"'}]`)).toBe(true);
  expect(needsPrLabels([["ci.yml", "not read"]], [])).toBe(true);
  expect(needsPrLabels([["ci.yml", "on: ["]], [])).toBe(true);
  expect(needsPrLabels([], undefined)).toBe(true);
  expect(needsPrLabels([], [{ path: ".github/workflows/new.yml" }])).toBe(true);
});

test("Origin's TypeScript checks run during review unless they can depend on labels", async () => {
  const w = world();
  w.k.train.github.workflowFiles = async () => [["origin.ci.ts", "export default {};\n"]];
  behind(w, 1);
  await w.k.enqueue(1);
  expect(log(w)).toEqual(["rebase #1"]);
  const reviewed = head(w, 1);
  w.k.commitMain({ later: "2" });
  w.done.set(reviewed, "success");
  w.reviews.set(1, "clean");
  await passes(w);
  expect(w.k.change(1)).toMatchObject({ state: "merged", headSha: reviewed });
  expect(needsPrLabels([["origin.ci.ts", "export default pr => pr.labels.includes(next)"]], [])).toBe(true);
  expect(needsPrLabels([], [{ path: "origin.ci.ts" }])).toBe(true);
});

test("only workflows reachable from PR jobs need their labels, including nested local calls", () => {
  const pr = { base: "main", head: "fleetd/change" };
  const call = (event: string, file: string) => `on: ${event}\njobs:\n  check:\n    uses: ./.github/workflows/${file}.yml`;
  const check = (root: string, leaf?: string) => needsPrLabels([
    [".github/workflows/ci.yml", root],
    [".github/workflows/middle.yml", call("workflow_call", "leaf")],
    ...(leaf === undefined ? [] : [[".github/workflows/leaf.yml", leaf] as [string, string]]),
  ], [], pr);
  const query = "on: workflow_call\njobs:\n  check:\n    steps: [{run: 'gh issue list --label next'}]";
  expect(check(call("pull_request", "leaf"), query)).toBe(true);
  expect(check(call("pull_request", "middle"), query)).toBe(true);
  expect(check(call("workflow_dispatch", "middle"), query)).toBe(false);
  expect(check(call("pull_request", "middle"), `on:
  workflow_call:
    inputs:
      endpoint:
        type: string
        default: repos/acme/storefront/issues?labels=fleetd%3Anext
jobs:
  check:
    runs-on: ubuntu-latest
    steps: [{run: 'gh api "\${{ inputs.endpoint }}"'}]
`)).toBe(true);
  expect(check(call("pull_request", "middle"))).toBe(true);
  expect(check(call("pull_request", "middle"), "on: [")).toBe(true);
  expect(check(call("pull_request", "middle"), "on: workflow_call\njobs:\n  check:\n    uses: owner/repo/.github/workflows/check.yml@main")).toBe(true);
  expect(check(call("pull_request", "middle"), call("workflow_call", "middle"))).toBe(false);
  expect(check("on: { pull_request: { types: [labeled] } }\njobs: { check: { runs-on: ubuntu-latest } }")).toBe(false);
});

test("labeling issues and PRs outside PR workflows leaves the review and checks side by side", () => {
  const workflows: [string, string][] = [
    ["mac.yml", `on: workflow_call
jobs:
  report:
    steps:
      - run: gh api "$issues?labels=nightly-failed&state=all"
      - run: gh issue create --label nightly-failed --title failed
  screens:
    uses: ./.github/workflows/desktop-qa.yml
`],
    ["pin-bump.yml", `on:
  push: { branches: [main] }
  workflow_run: { workflows: [CI], types: [completed] }
  schedule: [{ cron: "0 0 * * *" }]
jobs:
  bump:
    if: github.event.workflow_run.conclusion == 'success'
    steps:
      - uses: actions/checkout@v4
      - run: gh pr view "$number" --json labels
      - run: gh pr edit "$number" --add-label fleetd-train
      - run: gh pr create --label fleetd:next
`],
  ];
  expect(needsPrLabels(workflows, [], { base: "main", head: "fleetd/change" })).toBe(false);
});

const queries: Record<string, string> = {
  cli: `gh pr view 1 --repo acme/storefront --json labels --jq 'any(.labels[]; .name == "fleetd:next")'`,
  env: `gh api "$ENDPOINT" --jq 'any(.[]; .name == "fleetd:next")'`,
  issues: `gh api "repos/acme/storefront/issues?labels=fleetd%3Anext" --jq 'any(.[]; .number == 1)'`,
  search: `gh search prs --repo acme/storefront --label fleetd:next --json number --jq 'any(.[]; .number == 1)'`,
};
for (const mode of ["verify_after", "test_first"] as MergeMode[]) {
  for (const [when, label] of [["before", "'fleetd:next'"], ["before", "vars.TRAIN_LABEL"], ["before", "script"], ["before", "cli"], ["before", "issues"], ["before", "env"], ["before", "search"], ["during", "'FLEETD:NEXT'"], ["in PR", "vars.TRAIN_LABEL"]] as const) {
    test(`${mode}: the required job sees the label on synchronize (main moves ${when}, ${label})`, async () => {
      const w = world(mode);
      const { k } = w;
      k.gh.required = ["ci", "slow"];
      const query = queries[label];
      const env = label === "env" ? `env:
  ENDPOINT: repos/\${{ github.repository }}/issues/\${{ github.event.number }}/labels` : "";
      const workflow = { ".github/workflows/ci.yml": label === "script" || query ? `on: pull_request
${env}
jobs:
  ci:
    runs-on: ubuntu-latest
    outputs:
      next: \${{ steps.gate.outputs.result }}
    steps:
      - id: gate
        ${query ? `run: |
          next=$(${query})
          echo "result=$next" >> "$GITHUB_OUTPUT"` : `uses: actions/github-script@v7
        with:
          script: return context.payload.pull_request.labels.some(l => l.name === "fleetd:next")`}
  slow:
    needs: ci
    if: needs.ci.outputs.next == 'true'
    runs-on: ubuntu-latest
    steps: [{run: 'echo ok'}]
` : `on: pull_request
jobs:
  ci:
    runs-on: ubuntu-latest
    steps: [{run: 'echo ok'}]
  slow:
    if: contains(github.event.pull_request.labels.*.name, ${label})
    runs-on: ubuntu-latest
    steps: [{run: 'echo ok'}]
` };
      if (when !== "in PR") k.commitMain(workflow);
      k.pr(1, "fleetd/T1-a", when === "in PR" ? workflow : { one: "1" });
      if (when === "before") k.commitMain({ two: "2" });
      const ran = () => k.gh.log.includes("label #1") && k.gh.log.indexOf("label #1") < k.gh.log.indexOf("rebase #1");
      k.gh.runs = () => [job(1, 1, "ci", "success"), job(2, 1, "slow", ran() ? "success" : "skipped")];
      await k.enqueue(1);
      const duringReview = log(w);
      if (when !== "before") k.commitMain({ two: "2" });
      w.reviews.set(1, "clean");
      await passes(w);
      expect(k.change(1).state).toBe("merged");
      expect(ran()).toBe(true);
      expect(duringReview).toEqual([]);
    });
  }

  test(`${mode}: a PR behind main is brought up to date before its review, so its checks run beside it and it lands when both are done`, async () => {
    const w = world(mode);
    behind(w, 1);
    const old = head(w, 1);
    await w.k.enqueue(1);
    const now = head(w, 1);
    expect(now).not.toBe(old);
    expect(gitOut(w.k.origin, ["merge-base", "--is-ancestor", main(w), now])).toBeDefined();
    expect(w.k.change(1)).toMatchObject({ state: "reviewing", headSha: now });
    expect(w.reviewed).toEqual([`#1 ${now}`]);
    w.done.set(now, "success");
    await passes(w);
    expect(w.k.change(1).state).toBe("reviewing");
    w.reviews.set(1, "clean");
    await passes(w);
    expect(w.k.change(1)).toMatchObject({ state: "merged", headSha: now });
    expect(log(w)).toEqual(["rebase #1", "merge #1"]);
  });
}

test("main moving on during the review starts no new round where a merge isn't held to it, and one where it is", async () => {
  for (const mode of ["verify_after", "test_first"] as MergeMode[]) {
    const w = world(mode);
    behind(w, 1);
    await w.k.enqueue(1);
    const first = head(w, 1);
    w.done.set(first, "success");
    w.k.commitMain({ "a.txt": "a\n" });
    await passes(w);
    w.k.commitMain({ "b.txt": "b\n" });
    await passes(w);
    expect(head(w, 1)).toBe(first);
    const runs = w.k.gh.runs;
    w.k.gh.runs = (sha) => {
      if (sha === head(w, 1)) w.done.set(sha, "success");
      return runs!(sha);
    };
    w.reviews.set(1, "clean");
    await passes(w);
    expect(w.k.change(1).state).toBe("merged");
    expect(log(w)).toEqual(mode === "verify_after" ? ["rebase #1", "merge #1"] : ["rebase #1", "rebase #1", "merge #1"]);
    expect(w.reviewed).toEqual([`#1 ${first}`]);
  }
});

test("unknown mergeability waits without spending the checks that ran during review", async () => {
  const w = world();
  behind(w, 1);
  await w.k.enqueue(1);
  const reviewed = head(w, 1);
  w.done.set(reviewed, "success");
  w.k.commitMain({ later: "2" });
  w.k.gh.pulls.get(1)!.mergeable = undefined;
  w.reviews.set(1, "clean");
  await passes(w, w.k.train, 1);
  expect(w.k.change(1).state).toBe("ready");
  expect(w.k.train.records.wait(w.k.change(1).changeId, "base_in")?.state).toBe("in");
  expect(log(w)).toEqual(["rebase #1"]);
  w.k.gh.pulls.get(1)!.mergeable = true;
  await passes(w);
  expect(w.k.change(1)).toMatchObject({ state: "merged", headSha: reviewed });
  expect(log(w)).toEqual(["rebase #1", "merge #1"]);
});

test("a PR that has main already is reviewed as it is and starts nothing", async () => {
  const w = world();
  w.k.pr(1, "fleetd/T1-a", { "a.txt": "a\n" });
  const own = head(w, 1);
  // Its writer's own checks are running before the train sees the PR.
  expect(w.k.gh.runs!(own)[0]).toMatchObject({ status: "in_progress" });
  await w.k.enqueue(1);
  w.k.commitMain({ "later.txt": "l\n" });
  w.done.set(own, "success");
  w.reviews.set(1, "clean");
  await passes(w);
  expect(log(w)).toEqual(["merge #1"]);
  expect(w.k.change(1).headSha).toBe(own);
});

test("a PR that conflicts with main as it joins stays as its writer pushed it, and what they resolve is reviewed", async () => {
  const w = world();
  w.k.pr(1, "fleetd/T1-a", { "README.md": "mine\n" });
  const own = head(w, 1);
  w.k.commitMain({ "README.md": "theirs\n" });
  await w.k.enqueue(1);
  expect(head(w, 1)).toBe(own);
  w.done.set(own, "success");
  w.reviews.set(1, "clean");
  await passes(w);
  expect(w.k.change(1).state).toBe("needs_rebase");
  git(w.k.clone, ["fetch", "-q", "origin"]);
  git(w.k.clone, ["checkout", "-q", "-B", "fleetd/T1-a", "origin/main"]);
  writeFileSync(join(w.k.clone, "README.md"), "both\n");
  git(w.k.clone, ["commit", "-q", "-am", "both"]);
  git(w.k.clone, ["push", "-q", "-f", "origin", "fleetd/T1-a:fleetd/T1-a"]);
  const both = head(w, 1);
  w.done.set(both, "success");
  await passes(w);
  expect(w.k.change(1)).toMatchObject({ state: "reviewing", headSha: both });
  expect(log(w)).toEqual([]);
  w.reviews.set(1, "clean");
  await passes(w);
  expect(w.k.change(1).state).toBe("merged");
});

test("findings while the checks run hold it, green as it is, until the writer's push is reviewed and checked", async () => {
  const w = world();
  behind(w, 1);
  await w.k.enqueue(1);
  const first = head(w, 1);
  w.reviews.set(1, "blocked");
  await passes(w);
  w.done.set(first, "success");
  await passes(w);
  expect(w.k.change(1)).toMatchObject({ state: "reviewing", headSha: first });
  expect(push(w, 1, { "fix.txt": "fix\n" })).toBe(true);
  const fixed = head(w, 1);
  w.done.set(fixed, "success");
  await passes(w);
  // It has main already: only its review is left.
  expect(w.k.change(1)).toMatchObject({ state: "reviewing", headSha: fixed });
  w.reviews.set(1, "clean");
  await passes(w);
  expect(log(w)).toEqual(["rebase #1", "merge #1"]);
  expect(w.k.change(1).headSha).toBe(fixed);
});

test("a check that fails during the review stops the PR once it is reviewed", async () => {
  const w = world();
  behind(w, 1);
  await w.k.enqueue(1);
  w.done.set(head(w, 1), "failure");
  await passes(w);
  expect(w.k.change(1).state).toBe("reviewing");
  w.reviews.set(1, "clean");
  await passes(w);
  expect(w.k.change(1)).toMatchObject({ state: "ci_failed", headSha: head(w, 1) });
  expect(log(w)).toEqual(["rebase #1"]);
});

test("a writer's push while main is taken in wins, the hub restarting in the middle too", async () => {
  for (const [dies, before] of [[false, true], [false, false], [true, true], [true, false]]) {
    let w: World;
    let armed = true;
    w = world("verify_after", (gh) => ({
      run: async (args: string[], ...rest: unknown[]) => {
        const go = () => (gh.run as (...of: unknown[]) => Promise<never>)(args, ...rest);
        if (args[1] !== "update-branch" || !armed) return go();
        armed = false;
        // Before GitHub looks at the branch, or right after it rebased it: from the writer's old head by force, as one who never fetched.
        const out = before ? undefined : await go();
        const branch = gh.pulls.get(1)!.branch;
        git(w.k.clone, ["checkout", "-q", "-B", branch, old]);
        writeFileSync(join(w.k.clone, "more.txt"), "more\n");
        git(w.k.clone, ["add", "-A"]);
        git(w.k.clone, ["commit", "-q", "-m", "more"]);
        git(w.k.clone, ["push", "-q", "-f", "origin", `${branch}:${branch}`]);
        if (dies) throw new Error("the hub stopped here");
        return out ?? go();
      },
    }) as never);
    behind(w, 1);
    const old = head(w, 1);
    await w.k.enqueue(1).catch(() => {});
    const train = dies ? w.k.restarted() : w.k.train;
    await passes(w, train);
    const now = head(w, 1);
    expect(gitOut(w.k.origin, ["cat-file", "-e", `${now}:more.txt`])).toBeDefined();
    expect(gitOut(w.k.origin, ["merge-base", "--is-ancestor", main(w), now])).toBeDefined();
    expect(w.k.change(1)).toMatchObject({ state: "reviewing", headSha: now });
    w.done.set(now, "success");
    w.reviews.set(1, "clean");
    await passes(w, train);
    expect(w.k.change(1)).toMatchObject({ state: "merged", headSha: now });
    expect(gitOut(w.k.origin, ["cat-file", "-e", "main:more.txt"])).toBeDefined();
    expect(log(w).filter((l) => l === "merge #1")).toHaveLength(1);
  }
});

test("a writer who pushes from their old head is refused, does what the train's message says, and nothing is lost", async () => {
  for (const extra of [{}, { rebaseable: false }]) {
    const w = world();
    behind(w, 1, extra);
    const old = head(w, 1);
    await w.k.enqueue(1);
    const trains = head(w, 1);
    expect(trains).not.toBe(old);
    expect(push(w, 1, { "more.txt": "more\n" }, old)).toBe(false);
    const branch = w.k.gh.pulls.get(1)!.branch;
    const said = PromptSet.defaults().render("pr.fix", { pr: "#1", problem: "a finding", findings: "", branch });
    const steps = [...said.matchAll(/`(git [^`]+)`/g)].map((m) => m[1]!.split(" ").slice(1));
    expect(steps).toHaveLength(2);
    for (const step of steps) git(w.k.clone, step);
    git(w.k.clone, ["push", "-q", "origin", `${branch}:${branch}`]);
    const now = head(w, 1);
    for (const path of ["f1.txt", "more.txt", "old1.txt"]) expect(gitOut(w.k.origin, ["cat-file", "-e", `${now}:${path}`])).toBeDefined();
    expect(gitOut(w.k.origin, ["merge-base", "--is-ancestor", trains, now])).toBeDefined();
    w.done.set(now, "success");
    await passes(w);
    w.reviews.set(1, "clean");
    await passes(w);
    expect(w.k.change(1)).toMatchObject({ state: "merged", headSha: now });
  }
});

test("main taken in over 30 minutes before the merge is taken in and tested once more, whenever the review ended", async () => {
  for (const late of ["review", "checks"]) {
    const w = world();
    behind(w, 1);
    await w.k.enqueue(1);
    const first = head(w, 1);
    w.k.commitMain({ "later.txt": "l\n" });
    const start = w.k.clock.ms;
    const runs = w.k.gh.runs;
    w.k.gh.runs = (sha) => {
      const now = w.k.clock.ms - start;
      if (sha === first && (late === "review" || now > BASE_IN_MS)) w.done.set(sha, "success");
      if (sha === head(w, 1) && sha !== first) w.done.set(sha, "success");
      return runs!(sha);
    };
    w.k.clock.ms += late === "review" ? BASE_IN_MS : BASE_IN_MS - 2 * MINUTE;
    w.reviews.set(1, "clean");
    await passes(w);
    expect(w.k.change(1).state).toBe("merged");
    expect(w.k.change(1).headSha).not.toBe(first);
    expect(log(w)).toEqual(["rebase #1", "rebase #1", "merge #1"]);
    expect(w.reviewed).toEqual([`#1 ${first}`]);
  }
});

for (const moves of [false, true]) {
  test(`31-minute checks on ${moves ? "a moving" : "an unchanged"} main finish after at most one refresh`, async () => {
    const seen = new Set<string>();
    const branch = "fleetd/T1-a";
    const k = new Kit({ sleep: async (ms) => {
      const sha = k.gh.headOf(branch)!;
      if (k.change(1).state === "ci" && !seen.has(sha)) {
        seen.add(sha);
        k.clock.ms += 31 * MINUTE;
        if (moves) k.commitMain({ [`other${seen.size}`]: "3" });
      } else k.clock.ms += ms;
    } });
    kits.push(k);
    k.host.mode = "verify_after";
    k.gh.upToDate = false;
    k.gh.required = ["ci"];
    k.pr(1, branch, { one: "1" });
    k.commitMain({ two: "2" });
    k.gh.runs = (sha) => [job(1, 1, "ci", sha === k.gh.headOf(branch) && !seen.has(sha) ? undefined : "success")];
    await k.enqueue(1);
    for (let i = 0; i < (moves ? 2 : 1); i++) {
      k.clock.ms += 10_000;
      await k.train.step(REPO);
      await k.train.lanes.idle();
    }
    expect(k.change(1).state).toBe("merged");
    expect(seen.size).toBe(moves ? 2 : 1);
    expect(seen.has(k.change(1).headSha)).toBe(true);
  });
}

test("a held PR, one a person merges and one whose approval a push would drop are left as they are", async () => {
  const w = world();
  behind(w, 1, { labels: ["hold"] });
  await w.k.enqueue(1);
  w.k.host.who = { merges: "people", rules: { itself: [], person: ["**"] } };
  behind(w, 2);
  await w.k.enqueue(2);
  expect(log(w)).toEqual([]);
  w.k.host.who = undefined as never;
  // Merged in, not rebased, where a rebase would drop the approval.
  const v = world();
  v.k.gh.approvals = { dismissStale: true };
  behind(v, 3, { approved: true });
  await v.k.enqueue(3);
  expect(log(v)).toEqual(["update #3"]);
  expect(v.k.gh.pulls.get(3)!.approved).toBe(true);
});

test("the hub stopped at any call to GitHub, and started again: it lands once, reviewed and green, at the head reviewed", async () => {
  let calls = 0;
  let at = 0;
  const run = async (dieAt: number): Promise<number> => {
    calls = 0;
    at = dieAt;
    let dead = false;
    const w = world("verify_after", (gh) => ({
      run: async (args: string[], ...rest: unknown[]) => {
        if (dead) return new Promise<never>(() => {});
        const out = await (gh.run as (...of: unknown[]) => Promise<never>)(args, ...rest);
        if (++calls !== at) return out;
        // Done there, its answer lost: everything the old hub still does hangs.
        dead = true;
        stop();
        return new Promise<never>(() => {});
      },
    }) as never);
    let stop = () => {};
    const stopped = new Promise<void>((resolve) => (stop = resolve));
    behind(w, 1);
    let train = w.k.train;
    const way = async (): Promise<void> => {
      if (!w.k.train.records.latestFor(REPO, 1)) await train.enqueue(PROJECT, { taskId: "T1", prUrl: `https://github.com/${REPO}/pull/1` });
      await passes(w, train, 2);
      w.done.set(head(w, 1), "success");
      if (w.k.train.records.latestFor(REPO, 1)!.state === "reviewing") w.reviews.set(1, "clean");
      await passes(w, train, 4);
    };
    await Promise.race([way(), stopped]);
    if (dead) {
      dead = false;
      train = w.k.restarted();
      await way();
    }
    const c = w.k.train.records.latestFor(REPO, 1)!;
    expect([dieAt, c.state, log(w).filter((l) => l === "merge #1").length]).toEqual([dieAt, "merged", 1]);
    expect(w.reviewed.length).toBeGreaterThan(0);
    return calls;
  };
  const all = await run(-1);
  for (let i = 1; i <= all; i++) await run(i);
}, 120_000);

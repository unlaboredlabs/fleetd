// The bench's pure parts: the card's numbers and headline, the verdict and score lines, the train's words rewritten for
// a local branch, JUnit reading, the transcripts' usage, and what the freeze cleans out and leaves out; and what a
// replay's sandbox shows, where the devbox can make one.
// `npm run bench:test --prefix tests/lab`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { card, compare, estimate, FIRST_GUESS, headline, summarize } from "./card.ts";
import { type Case, notReplayable, sampleOf, scrub } from "./cases.ts";
import { groupOf, passedIn } from "./hidden_tests.ts";
import { fixPrompt, parseScore, parseVerdict, reviewPrompt, type RunResult, nodeDirName, sandboxFor, transcriptUsage } from "./run_case.ts";

const usage = (tokens: number, costUsd: number) => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: tokens, cacheWriteTokens: 0, costUsd });
const run = (caseId: string, rep: number, over: Partial<RunResult> = {}): RunResult => ({
  caseId,
  rep,
  variant: "baseline",
  startedAt: "2026-12-11T00:00:00Z",
  minutes: 30,
  pushed: true,
  checkPassed: true,
  blockingByRound: [0],
  merged: true,
  mergedClean: true,
  tests: null,
  judge: 8,
  judgeWhy: "",
  writer: usage(1_000_000, 10),
  scoring: usage(100_000, 2),
  nudges: 0,
  ...over,
});
const kase = (id: string, size: Case["size"] = "s"): Case => ({
  id,
  repo: "fleetd",
  title: `Case ${id}`,
  brief: "Do the thing.",
  base: "a".repeat(40),
  paths: [],
  model: "claude-opus-5-5",
  reasoning: "high",
  area: "hub",
  size,
  history: {
    pr: 1,
    merged: "b".repeat(40),
    mergedAt: "2026-12-01T00:00:00Z",
    diff: { files: 1, additions: 10, deletions: 1, tests: [], paths: ["fleetd/src/hub/x.ts"], sha256: "" },
    reviewRounds: 2,
    blockedRounds: 1,
    mergedClean: false,
    reverted: false,
    brokeLater: [],
    writerMinutes: 40,
  },
});

test("summarize: each number is the mean over the passes, with their range", () => {
  const runs = [
    run("a", 1),
    run("b", 1, { merged: false, mergedClean: false, blockingByRound: [2, 1, 1] }),
    run("a", 2),
    run("b", 2, { blockingByRound: [1, 0], mergedClean: false }),
  ];
  const s = summarize(runs);
  assert.equal(s.cases, 2);
  assert.equal(s.passes, 2);
  assert.deepEqual(s.merged, { mean: 0.75, min: 0.5, max: 1 });
  assert.deepEqual(s.rounds, { mean: 1.75, min: 1.5, max: 2 });
  assert.equal(s.cost.mean, 10);
});

test("summarize: a run the bench couldn't carry out is left out", () => {
  const s = summarize([run("a", 1), run("b", 1, { error: "timed out: the node online", merged: false })]);
  assert.equal(s.failedToRun, 1);
  assert.equal(s.merged.mean, 1);
});

test("compare: same merges by each case's majority, fewer rounds and tokens on the cases both ran", () => {
  const base = [run("a", 1), run("a", 2), run("b", 1, { blockingByRound: [1, 0] }), run("b", 2, { blockingByRound: [1, 0] }), run("c", 1)];
  const variant = [
    run("a", 1, { writer: usage(500_000, 4) }),
    run("a", 2, { writer: usage(500_000, 4) }),
    run("b", 1, { merged: false, blockingByRound: [1, 1, 1], writer: usage(500_000, 4) }),
    run("b", 2, { merged: false, blockingByRound: [1, 1, 1], writer: usage(500_000, 4) }),
  ];
  const c = compare(variant, base);
  assert.equal(c.cases, 2);
  assert.equal(c.sameMerges, 1);
  assert.equal(c.mergedVariant, 1);
  assert.equal(c.mergedBaseline, 2);
  assert.ok(Math.abs(c.fewerRounds + 1 / 3) < 1e-9);
  assert.equal(c.fewerTokens, 0.5);
  assert.equal(headline(c), "same merges on 1 of 2 (1 merged against the baseline's 2), 33% more review rounds, 50% fewer tokens");
});

test("card: the headline for a variant, the history beside, a row per case and the runs it couldn't carry out", () => {
  const text = card({
    variant: "cheap-helpers",
    describe: "`{}`",
    runs: [run("a", 1), run("a", 2, { error: "hub didn't start" })],
    cases: [kase("a")],
    baseline: [run("a", 1), run("a", 2)],
    command: "npm run bench",
    at: "2026-12-11T00:00:00Z",
  });
  assert.match(text, /^# Bench: cheap-helpers/u);
  assert.match(text, /\*\*same merges on 1 of 1 .*0% fewer review rounds, 0% fewer tokens\.\*\*/u);
  assert.match(text, /\| Merged on the first review \| 100% \| 0% \|/u);
  assert.match(text, /\| a Case a \| s, hub \| 2 rounds \| 1✓ error \|/u);
  assert.match(text, /- a pass 2: hub didn't start/u);
});

test("sampleOf: small, medium and large in turn, in the frozen order, the same for the same size", () => {
  const all = [kase("s1"), kase("s2"), kase("s3"), kase("s4"), kase("m1", "m"), kase("m2", "m"), kase("l1", "l")];
  assert.deepEqual(
    sampleOf(all, 5).map((c) => c.id),
    ["s1", "m1", "l1", "s2", "m2"],
  );
  assert.deepEqual(
    sampleOf(all, 20).map((c) => c.id),
    ["s1", "m1", "l1", "s2", "m2", "s3", "s4"],
  );
  assert.deepEqual(sampleOf(all, 5), sampleOf(all, 5));
});

test("estimate: each case at its size's mean all-in cost from the runs that pushed, else the size's first guess", () => {
  const cases = [kase("a"), kase("b"), kase("c"), kase("d", "m"), kase("e", "l")];
  const earlier = [run("a", 1), run("a", 2, { writer: usage(0, 4), scoring: usage(0, 0) }), run("b", 1, { pushed: false }), run("c", 1, { error: "x" })];
  const e = estimate([cases[0]!, cases[3]!, cases[3]!], earlier, cases);
  assert.equal(e.usd, (12 + 4) / 2 + 2 * FIRST_GUESS.m.usd);
  assert.equal(e.minutes, 30 + 2 * FIRST_GUESS.m.minutes);
  assert.deepEqual(
    e.sizes.map((x) => [x.size, x.priced]),
    [
      ["s", true],
      ["m", false],
    ],
  );
  assert.equal(estimate([], [], cases).usd, 0);
});

test("parseVerdict and parseScore read their last line", () => {
  assert.deepEqual(parseVerdict('Looked at it.\nVERDICT {"blocking": [], "nonBlocking": 2}'), { blocking: [], nonBlocking: 2 });
  assert.deepEqual(parseVerdict('VERDICT {"blocking": ["a"]}\nthen\nVERDICT {"blocking": ["x.ts:3: crash"], "nonBlocking": 0}')?.blocking, ["x.ts:3: crash"]);
  assert.equal(parseVerdict("No verdict here"), undefined);
  assert.equal(parseVerdict("VERDICT {not json}"), undefined);
  assert.deepEqual(parseScore('SCORE {"score": 7, "why": "most of it"}'), { score: 7, why: "most of it" });
  assert.equal(parseScore('SCORE {"score": 11}'), undefined);
});

test("reviewPrompt: the reviewer's words for a branch on a local origin, verdict as a line", () => {
  const reviewer =
    "Review pull request {{prUrl}} at head {{headSha}}. You are an independent reviewer: judge the diff (`gh pr diff {{prNumber}} --repo {{repo}}`) against the goal and done-when (and any `Unsure:` doubt shown below), and do not read the PR description or comments.\nJudge intent first. On a later round, read the earlier rounds' open blocking findings with `review_read`, and confirm each.\nFinish with the `report` tool: list each finding.";
  const out = reviewPrompt(reviewer, kase("a"), "fleetd/T1-x", "c0ffee", 2, ["x.ts:1: crash"]);
  assert.match(out, /^Review branch fleetd\/T1-x at head c0ffee of this repo's origin\. /u);
  assert.match(out, /\(`git fetch origin fleetd\/T1-x && git diff origin\/main\.\.\.c0ffee`\)/u);
  assert.match(out, /shown below\), and do not read its commit messages for claims\./u);
  assert.match(out, /take the earlier rounds' blocking findings below, and confirm each/u);
  assert.doesNotMatch(out, /gh pr|report` tool|review_read|\{\{/u);
  assert.match(out, /This is round 2\. .*VERDICT \{"blocking"/u);
  assert.match(out, /## Earlier rounds' blocking findings\n- x\.ts:1: crash/u);
  assert.match(out, /## The brief \(goal and done-when\)\nDo the thing\./u);
});

test("fixPrompt: the train's fix words for a branch", () => {
  const fix =
    "Fix your PR {{pr}}: {{problem}}.{{findings}}\nOn {{branch}}: fix it, push to the same PR, and stop. The train takes the new head by itself. Never merge it yourself.\nNever reset.";
  const out = fixPrompt(fix, "fleetd/T1-x", ["x.ts:1: crash"]);
  assert.equal(out, "Fix your PR branch fleetd/T1-x: the review found 1 blocking finding.\n- x.ts:1: crash\nOn fleetd/T1-x: fix it, push to the same branch, and stop.\nNever reset.");
});

test("passedIn: the passing tests of a JUnit report, bun's and vitest's", () => {
  const xml = `<testsuites><testsuite name="x.test.ts">
<testcase name="ok one" classname="suite" time="0.1" />
<testcase name="fails" classname="suite"><failure message="no"/></testcase>
<testcase name="skipped" classname="suite"><skipped/></testcase>
<testcase name="ok two" classname="suite"></testcase>
</testsuite></testsuites>`;
  assert.deepEqual([...passedIn(xml, "fleetd/x.test.ts")], ["fleetd/x.test.ts::suite::ok one", "fleetd/x.test.ts::suite::ok two"]);
});

test("groupOf: bun for fleetd and the cloud's tests, vitest for the desktop app, nothing for the rest", () => {
  assert.deepEqual(groupOf("fleetd", "fleetd/test/hub/a.test.ts"), { cwd: "fleetd", runner: "bun", file: "test/hub/a.test.ts" });
  assert.deepEqual(groupOf("fleetd", "app/desktop/src/b.test.tsx"), { cwd: "app/desktop", runner: "vitest", file: "src/b.test.tsx" });
  assert.deepEqual(groupOf("fleetd-cloud", "test/c.test.ts"), { cwd: ".", runner: "bun", file: "test/c.test.ts" });
  assert.equal(groupOf("fleetd", "app/mobile/src/d.test.ts"), undefined);
  assert.equal(groupOf("fleetd", "fleetd/test/node/fake.ts"), undefined);
});

test("transcriptUsage: each assistant message once, by its session, a subagent's to its session, priced by model", () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "bench-usage-"));
  try {
    const project = path.join(dir, "-home-x");
    fs.mkdirSync(path.join(project, "11111111-1111-1111-1111-111111111111", "subagents"), { recursive: true });
    const line = (id: string, model: string, u: Record<string, number>) => JSON.stringify({ type: "assistant", message: { id, model, usage: u } });
    fs.writeFileSync(
      path.join(project, "11111111-1111-1111-1111-111111111111.jsonl"),
      [line("m1", "claude-opus-5-5", { input_tokens: 1_000_000, output_tokens: 0 }), line("m1", "claude-opus-5-5", { input_tokens: 1_000_000, output_tokens: 0 }), '{"type":"user"}'].join("\n"),
    );
    fs.writeFileSync(path.join(project, "11111111-1111-1111-1111-111111111111", "subagents", "agent-1.jsonl"), line("m2", "claude-haiku-5-5", { output_tokens: 1_000_000 }));
    const out = transcriptUsage(dir);
    const u = out.get("11111111-1111-1111-1111-111111111111")!;
    assert.equal(out.size, 1);
    assert.equal(u.inputTokens, 1_000_000);
    assert.equal(u.outputTokens, 1_000_000);
    assert.equal(u.costUsd, 4 + 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scrub: keys, tokens, credentials, addresses and private hosts out; commits and paths stay", () => {
  const out = scrub(
    `token ghp_${"a1B2".repeat(6)} and sk-ant-${"x".repeat(20)}, https://me:pw@example.com/x, mail ada@example.com, 10.1.2.3 and 127.0.0.1, box.tail1234.ts.net, commit ${"0123456789abcdef".repeat(2)}abcdefab, path fleetd/src/hub/reviews/panel_rules.ts`,
    ["Ada"],
  );
  assert.doesNotMatch(out, /ghp_|sk-ant|me:pw|ada@|10\.1\.2\.3|ts\.net|\bAda\b/u);
  assert.match(out, /127\.0\.0\.1/u);
  assert.match(out, /0123456789abcdef0123456789abcdefabcdefab/u);
  assert.match(out, /fleetd\/src\/hub\/reviews\/panel_rules\.ts/u);
});

test("notReplayable: hard prerequisites only, not a passing mention", () => {
  assert.equal(notReplayable("Read artifact:engineering/plan first."), "reads a report");
  assert.equal(notReplayable("Run `gh pr view 12` to see it."), "reads GitHub");
  assert.equal(notReplayable("Start with wait_ci on #12."), "waits on a PR");
  assert.equal(notReplayable("Then use request_sign_in on the dashboard."), "needs a sign-in");
  assert.equal(notReplayable("Make the hub's deploy step retry; the iPhone app shows it."), undefined);
});

// A replay dir under the devbox user's home (an agent's TMPDIR is), which the sandbox hides with the rest of it.
const underHome = (process.env.TMPDIR ?? "").startsWith(`${fs.realpathSync(os.homedir())}/`);
test("nodeDirName: as long as a real node's home, never its name", () => {
  for (let i = 0; i < 50; i++) {
    const name = nodeDirName();
    assert.equal(name.length, ".fleetd/node".length);
    assert.match(name, /^\.fleetd\/[a-z0-9]{4}$/u);
    assert.notEqual(name, ".fleetd/node");
  }
});

test("sandboxFor: the replay's home at the user's own, its judge read-only, its temp writable, namespaces nestable", { skip: !underHome && "TMPDIR isn't under HOME" }, (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR!, "bench-sandbox-"));
  try {
    for (const d of ["home/src/fleetd", "git", "tmp", "lab", "bin", "judge"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
    fs.writeFileSync(path.join(dir, "home/marker"), "");
    fs.writeFileSync(path.join(dir, "judge/merged.diff"), "the diff\n");
    const prefix = sandboxFor({ repo: "fleetd" } as Case, dir, [process.execPath], nodeDirName());
    if (prefix.length === 0) return t.skip("this devbox can't make user namespaces");
    const script = [
      'ls -A "$HOME"',
      `cat '${dir}/judge/merged.diff'`,
      `touch '${dir}/judge/x' 2>/dev/null || echo judge-ro`,
      `touch '${dir}/tmp/x' && echo tmp-rw`,
      "unshare --user true && echo nested",
      "id -u",
    ].join("; echo; ");
    const out = spawnSync(prefix[0]!, [...prefix.slice(1), "sh", "-c", script], { encoding: "utf8", env: { PATH: process.env.PATH!, HOME: os.homedir() } });
    assert.equal(out.status, 0, out.stderr);
    const [listing, ...rest] = out.stdout.split("\n\n");
    assert.deepEqual(
      listing!.split("\n").filter((e) => !e.startsWith(".")),
      ["marker", "src"],
    );
    assert.deepEqual(rest.map((l) => l.trim()), ["the diff", "judge-ro", "tmp-rw", "nested", String(process.getuid?.())]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

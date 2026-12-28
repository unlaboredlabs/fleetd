// Which lines of a job's log name a failed test. The logs are cut from real runs of fleetd's own checks: a test that
// runs the installer or a command prints that program's own crosses, the same on every run, whatever test failed.
import { expect, test } from "bun:test";
import { failedTests } from "../../src/train/reruns.ts";

const stamped = (lines: string[]) => lines.map((l) => `2026-12-05T16:01:02.1234567Z ${l}\r\n`).join("");
/** What fleetd's installer and commands print while their tests run. */
const PRINTED = [
  "\u001b[31m✗\u001b[0m  Installing Claude Code curl: (6) Could not resolve host: claude.ai. Fix: run curl -fsSL https://claude.ai/install.sh | bash, then paste the join line again",
  "✗  workspace API key no machine runs agents yet, and the key is kept only on those, so it can't be saved yet. Fix: add this machine first: fleetd machine add --local",
  "✗  git is not installed; every agent works in a git checkout. Fix: sudo apt install git",
  "✗  your endpoint Nothing answers there. Fix: try it again with what it needs",
];

test("a program's own line with a cross names no test: only the runner's lines do", () => {
  const first = stamped(["(fail) until fleetd's return page answers, a sign-in from a tailnet address comes back to the workspace's own address, as before [5205.46ms]", ...PRINTED]);
  const again = stamped([...PRINTED, "(fail) Give the workspace an https address runs Tailscale Serve on a free https port, and says the fix when it can't [5371.74ms]"]);
  expect(failedTests(first)).toEqual(["until fleetd's return page answers, a sign-in from a tailnet address comes back to the workspace's own address, as before"]);
  expect(failedTests(again)).toEqual(["Give the workspace an https address runs Tailscale Serve on a free https port, and says the fix when it can't"]);
  expect(failedTests(stamped([...PRINTED, "× not there", "✘ not there"]))).toEqual([]);
});

test("a failed test has the same name on each run: without its time, or its number in the run", () => {
  const runs = [
    // Bun in colour, vitest, Playwright.
    ["\u001b[31m✗\u001b[0m d > quick\u001b[2m [3.71ms]\u001b[0m", "   × slow 705ms", "   × retried 1ms (retry x1)", " FAIL  a.test.ts > d > slow", "  ✘  23 [screens] › qa/screens.spec.ts:36:3 › connections~github · inline-github (13.7s)"],
    ["\u001b[31m✗\u001b[0m d > quick\u001b[2m [0.14ms]\u001b[0m", "   × slow 712ms", "   × retried 2ms (retry x1)", " FAIL  a.test.ts > d > slow", "  ✘   8 [screens] › qa/screens.spec.ts:36:3 › connections~github · inline-github (1.1m)"],
  ];
  for (const lines of runs) {
    expect(failedTests(stamped(lines))).toEqual(["d > quick", "slow", "retried", "a.test.ts > d > slow", "[screens] › qa/screens.spec.ts:36:3 › connections~github · inline-github"]);
  }
});

test("a test Bun prints in colour without a time, as it failed within microseconds, is named too", () => {
  // Bun 1.4.3's own bytes.
  const log = [
    "\u001b[0m\u001b[31m✗\u001b[0m\u001b[0m\u001b[1m reads a header\u001b[0m",
    "\u001b[0m\u001b[31m✗\u001b[0m \u001b[0mcart\u001b[2m > \u001b[0mbasket\u001b[2m >\u001b[0m\u001b[1m keeps its order\u001b[0m",
    "\u001b[0m\u001b[31m✗\u001b[0m \u001b[0mcart\u001b[2m >\u001b[0m\u001b[1m is slow\u001b[0m \u001b[0m\u001b[2m[\u001b[1m10.57ms\u001b[0m\u001b[2m]\u001b[0m",
    // A program's own, its title and its fix in bold.
    "\u001b[31m✗\u001b[0m  \u001b[1mGit\u001b[0m not installed. Fix: \u001b[1minstall it\u001b[0m",
    "\u001b[31m✗\u001b[0m  \u001b[1mGit\u001b[0m",
  ];
  expect(failedTests(stamped(log))).toEqual(["reads a header", "cart > basket > keeps its order", "cart > is slow"]);
});

test("the other runners' lines read as before", () => {
  const lines = ["test parser::reads ... FAILED", "FAIL [   0.512s] fleet parser::reads", "--- FAIL: TestParse (0.00s)", "FAILED tests/test_a.py::test_b - assert 1 == 2", "● parser › reads a header"];
  expect(failedTests(stamped(lines))).toEqual(["parser::reads", "fleet parser::reads", "TestParse", "tests/test_a.py::test_b", "parser › reads a header"]);
});

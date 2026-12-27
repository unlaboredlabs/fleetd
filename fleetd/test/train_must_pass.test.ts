// The checks a repo's `.fleetd/train.json` lists under `mustPass`: a writer may have pushed before its full check ran,
// so the train merges only once each of them ended in success on the very head it merges.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { ownCi } from "../src/hub/train/batch.ts";
import type { CheckRun } from "../src/hub/train/checks.ts";
import { checks, Fast, gated, isRed, mustPassed } from "../src/hub/train/rules.ts";
import { parse } from "../src/hub/train/settings.ts";
import { Kit, REPO } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
setDefaultTimeout(30_000);

const JOBS = (names: string[]) => `on: pull_request\njobs:\n${names.map((n) => `  ${n}:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n`).join("")}`;
const run = (id: number, name: string, over: Partial<CheckRun> = {}) => ({
  id, name, status: "completed", conclusion: "success", app: { slug: "github-actions" }, html_url: `https://github.com/${REPO}/actions/runs/5/job/${id}`, ...over,
});

/** A repo whose workflow runs `lint` and `full` on PRs, and which lists `full` as one that must pass. */
function kit(): Kit {
  const k = new Kit({ ciTimeoutMs: 20 * 60_000 });
  kits.push(k);
  k.commitMain({ ".github/workflows/ci.yml": JOBS(["lint", "full"]), ".fleetd/train.json": JSON.stringify({ mustPass: ["full"] }) });
  return k;
}
const merges = (k: Kit) => k.gh.log.filter((l) => l.startsWith("merge #"));

/** Takes a PR through the train with `full` (none: undefined) beside a green `lint`; the PR may bring `files`. */
async function through(k: Kit, full: Partial<CheckRun> | undefined, files: Record<string, string> = { "x.md": "x\n" }) {
  k.gh.runs = () => [run(11, "lint"), ...(full ? [run(12, "full", full)] : [])];
  k.pr(3, "fleetd/T3-x", files);
  await k.enqueue(3);
  await k.settle();
}

test("a PR merges once the check that must pass succeeded on its head", async () => {
  const k = kit();
  await through(k, {});
  expect(merges(k)).toEqual(["merge #3"]);
});

for (const conclusion of ["skipped", "neutral", "cancelled", "failure", "stale"]) {
  test(`a check that must pass and ended ${conclusion} keeps its PR out, alone and in a batch`, async () => {
    const k = kit();
    await through(k, { conclusion });
    expect(merges(k)).toEqual([]);
    expect(k.change(3).state).not.toBe("merged");
    expect(await ownCi(k.train, REPO, k.change(3), "main")).toBeDefined();
  });
}

test("the writer hears which check that must pass was only skipped", async () => {
  const k = kit();
  await through(k, { conclusion: "skipped" });
  expect(k.change(3).state).toBe("ci_failed");
  expect(k.host.sends.map(([, text]) => text).join("\n")).toContain("full (skipped)");
});

test("a check that must pass and never reported keeps its PR out", async () => {
  const k = kit();
  await through(k, undefined);
  expect(merges(k)).toEqual([]);
  expect(await ownCi(k.train, REPO, k.change(3), "main")).toBeDefined();
});

test("a pass on an older revision counts for nothing", async () => {
  const k = kit();
  k.pr(3, "fleetd/T3-x", { "x.md": "x\n" });
  await k.enqueue(3);
  const old = k.change(3).headSha;
  k.pr(3, "fleetd/T3-x", { "x.md": "x, then more\n" });
  k.gh.runs = (sha) => [run(11, "lint"), ...(sha === old ? [run(12, "full")] : [])];
  await k.enqueue(3);
  await k.settle();
  expect(k.change(3).headSha).not.toBe(old);
  expect(merges(k)).toEqual([]);
});

test("a PR whose own tree drops the check that must pass doesn't merge without it", async () => {
  const k = kit();
  await through(k, undefined, { ".github/workflows/ci.yml": JOBS(["lint"]) });
  expect(merges(k)).toEqual([]);
  expect(await ownCi(k.train, REPO, k.change(3), "main")).toBeDefined();
});

test("with a check that must pass, a PR no CI runs on never merges on its review alone", async () => {
  const k = new Kit({ ciTimeoutMs: 20 * 60_000 });
  kits.push(k);
  k.gh.runs = () => [];
  k.commitMain({ ".fleetd/train.json": JSON.stringify({ mustPass: ["full"] }) });
  expect(await k.train.repoWithoutCi(REPO, "main")).toBe(false);
  k.pr(3, "fleetd/T3-x", { "x.md": "x\n" });
  await k.enqueue(3);
  await k.settle();
  expect(merges(k)).toEqual([]);
});

test("without the list a skipped check counts as before", async () => {
  const k = new Kit();
  kits.push(k);
  k.commitMain({ ".github/workflows/ci.yml": JOBS(["lint", "full"]), ".fleetd/train.json": JSON.stringify({ fastChecks: ["full"] }) });
  await through(k, { conclusion: "skipped" });
  expect(merges(k)).toEqual(["merge #3"]);
});

test("the list is read as fast checks held to a stricter pass, and never left for after the merge", () => {
  expect(parse('{"fastChecks": ["a"], "mustPass": ["a", "b"]}')).toEqual({ fastChecks: ["a", "b"], afterMerge: [], mustPass: ["a", "b"] });
  expect(parse('{"fastChecks": ["a"]}')).toEqual({ fastChecks: ["a"], afterMerge: [] });
  expect(() => parse('{"mustPass": ["a"], "afterMerge": ["a"]}')).toThrow("afterMerge: a must pass before the merge");
  expect(() => parse('{"mustPass": "a"}')).toThrow("mustPass: expected a list of check names");
});

test("only success passes, and what a batch skips by design isn't held against the batch", () => {
  const settings = parse('{"mustPass": ["full"]}');
  const fast = new Fast([], settings);
  for (const conclusion of ["skipped", "neutral", "cancelled", "failure", "timed_out", null]) {
    const marked = mustPassed([run(1, "full", { conclusion })], settings);
    expect(marked.every(isRed)).toBe(true);
    expect(checks(gated(marked, fast)).kind).toBe("red");
  }
  expect(checks(gated(mustPassed([run(1, "full")], settings), fast)).kind).toBe("green");
  expect(checks(gated(mustPassed([run(1, "full", { conclusion: "skipped" })], settings, ["full"]), fast)).kind).toBe("green");
  const other = [run(2, "lint", { conclusion: "skipped" })];
  expect(mustPassed(other, settings)).toEqual(other);
  expect(mustPassed(other, undefined)).toBe(other);
});

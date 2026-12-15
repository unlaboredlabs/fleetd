import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Kit, REPO } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
setDefaultTimeout(30_000);

const kit = () => {
  const k = new Kit();
  kits.push(k);
  return k;
};

/** The test #1979 added, which failed in the train, passed on its re-run, merged, and then failed on main. */
const NEW_TEST = "a long whitespace run after a key's header or line is matched in linear time, and the key still hidden";
const OLD_TEST = "a session keeps its scratch dir through a node restart";

/** A job `id` of workflow run `run`, done with `conclusion`. */
const job = (id: number, run: number, name: string, conclusion: string) => ({
  id,
  name,
  status: "completed",
  conclusion,
  html_url: `https://github.com/${REPO}/actions/runs/${run}/job/${id}`,
});

/** `fleetd`'s failed log as GitHub serves it: a coloured step header, then Bun's own lines. */
const bunLog = (failing: string) =>
  [
    "2026-11-22T18:58:22.4046591Z \u001b[36;1mbun test --parallel=4\u001b[0m",
    "2026-11-22T18:58:54.7877500Z (pass) the train merges a green PR [98.10ms]",
    `2026-11-22T18:58:54.9047475Z (fail) redact > ${failing} [5012.28ms]`,
    "2026-11-22T18:59:54.2412571Z  1 fail",
  ].join("\n");

/** The required `fleetd` fails on the PR's head (job 10) and passes when the train re-runs it (job 11). */
function flakyOnce(k: Kit, failing: string): void {
  k.gh.required = ["fleetd"];
  k.gh.jobLogs.set(10, bunLog(failing));
  k.gh.runs = () => [job(10, 2, "fleetd", "failure"), ...(k.gh.reruns.length > 0 ? [job(11, 2, "fleetd", "success")] : [])];
}

const redactTests = (...names: string[]) => `import { expect, test } from "bun:test";\n\n${names.map((n) => `test("${n}", () => {\n  expect(1).toBe(1);\n});\n`).join("\n")}`;

// --- a PR's own flaky test goes back to its writer ---

test("a test the PR adds that fails in the train goes back to its writer, not re-run as a flake", async () => {
  const k = kit();
  flakyOnce(k, NEW_TEST);
  k.pr(7, "fleetd/T7-redact", { "test/redact.test.ts": redactTests(NEW_TEST) });
  await k.enqueue(7);
  await k.settle();
  expect(k.change(7).state).toBe("ci_failed");
  expect(k.gh.reruns).toEqual([]);
  expect(k.gh.log.some((l) => l.startsWith("merge "))).toBe(false);
  const sent = k.host.sends.at(-1)!;
  expect(sent[0]).toBe("T7");
  expect(sent[1]).toContain(`the failing test redact > ${NEW_TEST} (fleetd) is one this PR adds or changes`);
  expect(sent[1]).toContain("Make it pass every time");
  expect(k.host.sends.some(([, m]) => m.includes("flaky CI on"))).toBe(false);
  expect(k.host.wakes.some((w) => w.includes("flaky CI on"))).toBe(false);
});

// --- a check red on main with a fix under way opens no fix order ---

test("a check the train re-ran that GitHub leaves out of its list for a while stays pending, never read as green (fleetd-cloud #824)", async () => {
  const k = kit();
  // As fleetd-cloud #824 on 3d379d34, a repo that requires no checks: `check` failed (job 10) and the train re-ran it.
  // Until the re-run (job 11) started, GitHub listed only `pin` and `infra`, both green; then job 11 failed too.
  k.gh.jobLogs.set(10, bunLog(OLD_TEST));
  let reads = 0;
  k.gh.runs = () => {
    const green = [job(1, 2, "pin", "success"), job(2, 2, "infra", "success")];
    if (k.gh.reruns.length === 0) return [...green, job(10, 2, "check", "failure")];
    reads += 1;
    if (reads <= 3) return green;
    if (reads <= 6) return [...green, { ...job(11, 2, "check", "failure"), status: "in_progress", conclusion: null }];
    return [...green, job(11, 2, "check", "failure")];
  };
  k.pr(8, "fleetd/T8-x", { "x.md": "x\n" });
  await k.enqueue(8);
  await k.settle();
  expect(k.gh.reruns).toEqual([10]);
  expect(k.gh.log.filter((l) => l.startsWith("merge") || l.startsWith("status fleetd/train success"))).toEqual([]);
  expect(k.change(8).state).toBe("ci_failed");
});

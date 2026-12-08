// The merge train's rules hold under any sequence of events (train_model.ts): random pushes, CI results, holds, hand
// merges, main moving on, conflicts, review findings and hub restarts, in both merge modes, over the fake GitHub on a
// real git origin. Each sequence costs a fraction of a second, so a PR runs a few, seeded; the nightly deep run more.
import { afterEach, beforeAll, setDefaultTimeout, spyOn, test } from "bun:test";
import fc from "fast-check";
import { checkAsync, DEEP, DEEP_FACTOR } from "./fc.ts";
import { Model, type Op, type Setup } from "./train_model.ts";

setDefaultTimeout(120_000);
// The train logs each step it takes: thousands of lines over a run, none of them the test's.
beforeAll(() => {
  for (const level of ["info", "log", "warn"] as const) spyOn(console, level).mockImplementation(() => {});
});
let models: Model[] = [];
afterEach(() => {
  for (const m of models) m.done();
  models = [];
});

/** True one time in `n`. */
const oneIn = (n: number) => fc.nat(n - 1).map((x) => x === 0);
const ci = fc.constantFrom("success", "failure", "cancelled", "skipped") as fc.Arbitrary<"success" | "failure" | "cancelled" | "skipped">;
const prs = 3;
const pr = fc.integer({ min: 1, max: prs });
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.constant({ k: "step" } as Op) },
  { weight: 6, arbitrary: fc.record({ k: fc.constant("ci" as const), pick: fc.nat(5), result: ci }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("push" as const), pr, fail: oneIn(3), shared: oneIn(3) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constantFrom("hold" as const, "release" as const), pr }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("hand" as const), pr }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("main" as const), shared: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant({ k: "window" } as Op) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("review" as const), pr, blocking: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant({ k: "restart" } as Op) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("crash" as const), at: fc.integer({ min: 1, max: 6 }), done: fc.boolean() }) },
);
const setup: fc.Arbitrary<Setup> = fc.record({
  mode: fc.constantFrom("test_first" as const, "verify_after" as const),
  upToDate: fc.boolean(),
  prs: fc.array(fc.record({ person: oneIn(5), fail: oneIn(4), shared: oneIn(3) }), { minLength: prs, maxLength: prs }),
}).map((s) => (s.mode === "verify_after" ? { ...s, upToDate: false } : s));

async function holds(s: Setup, ops: Op[]): Promise<void> {
  const m = new Model(s, ops);
  models.push(m);
  try {
    await m.run();
  } finally {
    m.done();
    models = models.filter((x) => x !== m);
  }
  if (m.violations.length === 0) return;
  // The property's report names the events; the rules broken and what the train did are here.
  const report = `${m.violations.join("\n")}\n--- setup: ${JSON.stringify(s)}\n--- trace:\n${m.trace.join("\n")}`;
  process.stderr.write(`${report}\n`);
  throw new Error(report);
}

const plain = { person: false, fail: false, shared: false };

// Counterexamples the model found, kept as plain tests.

test("main moving on inside the window before a lone PR's merge: the landing is watched as untested", async () => {
  await holds({ mode: "test_first", upToDate: false, prs: [plain] }, [{ k: "window" }]);
});

test("main moving on inside the window before a batch's merge: the landing is watched as untested", async () => {
  await holds({ mode: "test_first", upToDate: false, prs: [plain, plain] }, [{ k: "window" }]);
});

test("the hub dies right after GitHub merged a lone PR onto a main moved in the window: the landing is watched as untested", async () => {
  // Shrunk from the nightly's seed 804091324: the restarted train finished the merge and never watched it.
  await holds({ mode: "test_first", upToDate: false, prs: [plain] }, [{ k: "step" }, { k: "crash", at: 2, done: true }, { k: "window" }, { k: "step" }]);
});

test("a hub that dies with a PR's merge decision read: the restarted train finishes what the dead one began", async () => {
  // Shrunk from the nightly's seed 2130654166 (path 34): the dead hub's pass moved #2 to merging after the restarted
  // one had taken #2 back in CI, and #2 sat in merging. The model now lets a dead hub run only up to its next GitHub call.
  const ops: Op[] = [
    { k: "step" },
    { k: "ci", pick: 2, result: "cancelled" },
    { k: "crash", at: 5, done: false },
    { k: "restart" },
    { k: "push", pr: 1, fail: false, shared: false },
    { k: "ci", pick: 2, result: "skipped" },
    { k: "ci", pick: 4, result: "skipped" },
    { k: "step" },
  ];
  await holds({ mode: "verify_after", upToDate: false, prs: [plain, plain, plain] }, ops);
});

/** Sequences on a PR; the nightly runs DEEP_FACTOR times as many, and FC_RUNS any number. */
const runs = 12;
const given = Number(process.env.FC_RUNS);
const sequences = Number.isInteger(given) && given > 0 ? given : DEEP ? runs * DEEP_FACTOR : runs;

// The test's time grows with its sequences (about half a second each, five allowed), so a deep run is never cut off
// mid-sequence: a cut would tear the model down under it and read as a counterexample that passes on replay.
// A PR run skips it (3.3 s); the nightly deep property run (mac.yml, FC_DEEP=1) runs it at DEEP_FACTOR times the runs.
test.if(DEEP)(
  "the train's rules hold under random events, in both merge modes",
  async () => {
    try {
      await checkAsync(fc.asyncProperty(setup, fc.array(op, { maxLength: 30 }), holds), { runs, endOnFailure: true });
    } finally {
      if (process.env.TRAIN_STATS === "1") process.stderr.write(`${JSON.stringify(Object.fromEntries([...Model.stats].sort()), null, 1)}\n`);
    }
  },
  60_000 + sequences * 5_000,
);

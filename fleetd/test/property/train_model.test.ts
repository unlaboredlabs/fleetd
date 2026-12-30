import { afterEach, beforeAll, setDefaultTimeout, spyOn, test } from "bun:test";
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

// A push behind main is brought up to date before its review (train/base_in.ts), whose CI runs beside it: the hub dies
// at each write the train makes on the way, before or after GitHub did it.
for (const mode of ["verify_after", "test_first"] as const) {
  test(`${mode}: a review and its CI side by side, main moving on and the hub dying at each write: it lands once, reviewed and green`, async () => {
    const side = async (again: Op, ...crash: Op[]) => {
      const shared = again.k === "main" && again.shared;
      const start: Op[] = [{ k: "reviewing", pr: 1 }, { k: "push", pr: 1, fail: false, shared }, { k: "main", shared: false }];
      const end: Op[] = [{ k: "ci", pick: 0, result: "success" }, { k: "step" }, { k: "review", pr: 1, blocking: false }, { k: "step" }, { k: "step" }];
      await holds({ mode, upToDate: false, prs: [plain, plain] }, [...start, ...crash, { k: "step" }, again, ...end]);
    };
    await side({ k: "main", shared: true });
    await side({ k: "push", pr: 1, fail: false, shared: true });
    for (let at = 1; at <= 5; at++) for (const done of [false, true]) await side({ k: "main", shared: false }, { k: "crash", at, done });
  });
}

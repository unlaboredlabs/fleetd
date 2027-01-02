// The same promises from the service and the self-hosted hub. Each test owns a real origin. Read both sides
// independently: a green record cannot hide a missing, duplicated or wrong commit, or the reverse.
import assert from "node:assert/strict";
import type { Change, ChangeState } from "../src/shared/contracts.ts";

type Files = Record<string, string>;
type During = "push main" | "hold" | "withdraw";
export type Setup = { noCi?: boolean; crash?: string };
export type Landing = {
  submit(files: Files): Promise<void>;
  redo(index: number, files: Files): Promise<void>;
  release(): Promise<void>;
  // Run until the records settle. A person's intervention happens while checks are pending.
  run(during?: During): Promise<Change[]>;
  git(...args: string[]): Promise<string>;
  told(): string[];
  /** The other person’s push, recorded before the train can touch main. */
  outside?: string;
  // A clean run discovers its own boundaries. Each replay must actually reach the requested crash.
  points: string[];
  crashed?: string;
  stop(): Promise<void>;
};

export function checkResult(names: string[]) {
  if (names.includes("FAIL") || (names.includes("half-a") && names.includes("half-b"))) return "failure";
  return names.includes("SKIP") ? "skipped" : "success";
}

// PRs can batch and GitHub currently accepts skipped checks. Change the latter here when PRs
// get the stricter check rule. Both implementations have to move together.
export const pullRequestRules = { groups: true, skipped: "merged" } as const;

type Make = (setup: Setup) => Promise<Landing>;
type Register = (name: string, run: () => Promise<void>, timeout: number) => void;

type Rules = { groups: boolean; skipped: "merged" | "ci_failed" };

function landings(make: Make, rules: Rules) {
  const withRepo = async (setup: Setup, body: (w: Landing, start: string) => Promise<void>) => {
    const w = await make(setup);
    try {
      await body(w, await w.git("rev-parse", "main"));
    } finally {
      await w.stop();
    }
  };

  const a = { a: "one\n" };
  // One record per submission in writer order, and exactly the corresponding commits on main.
  async function end(w: Landing, start: string, changes: Change[], states: ChangeState[], files: Files, outside?: string) {
    assert.deepEqual(changes.map((c) => c.state), states);
    const merged = new Set<string>();
    for (const c of changes) {
      if (c.state !== "merged") {
        assert.equal(c.mergedSha, undefined);
        continue;
      }
      assert.ok(c.mergedSha);
      assert.ok(c.patchId && c.reviews.some((r) => r.taskId && r.taskId !== c.taskId && r.patchId === c.patchId && r.blocking === 0), "independent review of the landed patch");
      if (!rules.groups) assert.ok(!merged.has(c.mergedSha), "each change lands alone");
      merged.add(c.mergedSha);
    }
    const log = await w.git("rev-list", "--reverse", start + "..main");
    const commits = log ? log.split("\n") : [];
    if (outside) assert.equal(commits.shift(), outside);
    assert.deepEqual(commits.sort(), [...merged].sort());
    if (!commits.length && !outside) assert.equal(await w.git("rev-parse", "main"), start);
    assert.equal(await w.git("diff", "--name-only", start, "main"), Object.keys(files).sort().join("\n"));
    for (const [file, text] of Object.entries(files)) assert.equal(await w.git("show", "main:" + file), text.trimEnd());
  }

  const clean = async (w: Landing, start: string) => {
    await w.submit(a);
    await end(w, start, await w.run(), ["merged"], a);
  };
  return { withRepo, a, end, clean };
}

export function landingCases(test: Register, make: Make, rules: Rules) {
  const { withRepo, a, end, clean } = landings(make, rules);
  const b = { b: "two\n" };
  const scenario = (name: string, body: Parameters<typeof withRepo>[1], setup: Setup = {}) =>
    test(name, () => withRepo(setup, body), 60_000);

  scenario("a clean change lands once", clean);
  scenario("a repo with no checks lands on independent review alone", clean, { noCi: true });

  scenario("two ready changes land together where groups are allowed, otherwise one at a time", async (w, start) => {
    await w.submit(a);
    await w.submit(b);
    const changes = await w.run();
    await end(w, start, changes, ["merged", "merged"], { ...a, ...b });
    assert.equal(changes[0]!.mergedSha === changes[1]!.mergedSha, rules.groups);
  });

  scenario("of three changes only the red one goes back to its writer", async (w, start) => {
    await w.submit(a);
    await w.submit({ FAIL: "bad\n" });
    await w.submit(b);
    const changes = await w.run();
    await end(w, start, changes, ["merged", "ci_failed", "merged"], { ...a, ...b });
    assert.match(changes[1]!.lastError ?? "", /CI|check/);
    assert.match(w.told().join("\n"), /CI failed|check/i);
  });

  scenario("green alone and red together, only one lands", async (w, start) => {
    await w.submit({ "half-a": "a\n" });
    await w.submit({ "half-b": "b\n" });
    const changes = await w.run();
    if (changes[0]!.state === "merged") await end(w, start, changes, ["merged", "ci_failed"], { "half-a": "a\n" });
    else await end(w, start, changes, ["ci_failed", "merged"], { "half-b": "b\n" });
  });

  scenario("a conflict goes back to the writer, then the corrected change lands once", async (w, start) => {
    await w.submit(a);
    await w.submit({ a: "two\n" });
    const changes = await w.run();
    const fix = changes.findIndex((c) => c.state === "needs_rebase");
    await end(w, start, changes, fix === 1 ? ["merged", "needs_rebase"] : ["needs_rebase", "merged"], { a: fix === 1 ? "one" : "two" });
    assert.match(w.told().join("\n"), /rebase|conflict/i);
    await w.redo(fix, { a: "both\n" });
    await end(w, start, await w.run(), ["merged", "merged"], { a: "both" });
  });

  scenario("a push to main during checks survives the landing", async (w, start) => {
    await w.submit(a);
    const changes = await w.run("push main");
    assert.ok(w.outside);
    await end(w, start, changes, ["merged"], { ...a, outside: "other" }, w.outside);
  });

  scenario("a hold during checks keeps main untouched until release", async (w, start) => {
    await w.submit(a);
    await end(w, start, await w.run("hold"), ["ready"], {});
    await w.release();
    await end(w, start, await w.run(), ["merged"], a);
  });

  scenario("withdrawn during checks, the change stays off main", async (w, start) => {
    await w.submit(a);
    await end(w, start, await w.run("withdraw"), ["abandoned"], {});
  });

  scenario("a skipped required check follows the repo's landing rules", async (w, start) => {
    const files = { SKIP: "skip\n" };
    await w.submit(files);
    await end(w, start, await w.run(), [rules.skipped], rules.skipped === "merged" ? files : {});
  });
}

/** As the cases above, apart from them: it takes as long as all of those together. */
export function landingRestarts(test: Register, make: Make, rules: Rules) {
  const { withRepo, clean } = landings(make, rules);
  test("a restart at each step, before and after each host write, still lands the reviewed change once", async () => {
    const points: string[] = [];
    await withRepo({}, async (w, start) => {
      await clean(w, start);
      points.push(...w.points);
    });
    assert.ok(points.length >= 4);
    for (const crash of points) {
      try {
        await withRepo({ crash }, async (w, start) => {
          await clean(w, start);
          assert.equal(w.crashed, crash);
        });
      } catch (cause) {
        throw new Error("restart " + crash, { cause });
      }
    }
  }, 180_000);
}

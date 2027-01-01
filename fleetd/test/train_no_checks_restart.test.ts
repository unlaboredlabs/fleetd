import { expect, test } from "bun:test";
import { Kit, REPO } from "./train_kit.ts";
import { setup, DOC, check, kit, merges, orgRule } from "./train_no_checks_kit.ts";

setup();

/** A restarted train can take a pass to pick up the queued PR. */
async function runQueued(k: Kit, train: Kit["train"]): Promise<void> {
  for (let i = 0; i < 5 && k.change(3).state === "ready"; i++) {
    k.clock.ms += 61_000;
    await train.step(REPO);
  }
}

test("what the classic protection required when last read is waited for while the branch doesn't say, after a restart too; a ruleset's old check isn't", async () => {
  const k = kit({ ciTimeoutMs: 120_000 });
  k.gh.classicChecks = ["integration"];
  let train = k.train;
  const read = async (ruleset: string) => {
    k.gh.required = [ruleset];
    k.clock.ms += 20 * 60_000;
    const { requiredChecks, requiredComplete } = await train.ciConfig(REPO, "main");
    return [requiredChecks, requiredComplete];
  };
  expect(await read("smoke")).toEqual([["integration", "smoke"], true]);
  k.gh.unreadable = ["contexts"];
  expect(await read("smoke")).toEqual([["integration", "smoke"], false]);
  expect(await read("unit")).toEqual([["integration", "unit"], false]);
  train = k.restarted();
  expect(await read("unit")).toEqual([["integration", "unit"], false]);
  k.gh.runs = () => [check({ name: "unit" })];
  k.pr(3, "fleetd/T3-x", { "x.md": "x\n" });
  await k.enqueue(3);
  await runQueued(k, train);
  expect(merges(k)).toEqual([]);
  k.gh.unreadable = [];
  k.gh.classicChecks = [];
  expect(await read("unit")).toEqual([["unit"], true]);
  k.gh.unreadable = ["contexts"];
  expect(await read("unit")).toEqual([["unit"], false]);
});

for (const restart of [false, true]) {
  for (const [source, unreadable] of [
    ["classic", ["contexts"]],
    ["classic", ["rules"]],
    ["classic", ["contexts", "rules"]],
    ["classic", ["workflows"]],
    ["ruleset", ["rules"]],
    ["organization workflow", ["rules"]],
    ["train.json", ["train.json"]],
  ] as const) {
    test(`the train waits for the last known ${source} requirement with ${unreadable.join(" and ")} unavailable, ${restart ? "after a restart" : "without a restart"}`, async () => {
      const k = kit({ ciTimeoutMs: 120_000 });
      k.gh.required = ["smoke"];
      if (source === "classic") k.gh.classicChecks = ["integration"];
      if (source === "ruleset") k.gh.required.push("integration");
      if (source === "organization workflow") k.gh.moreRules = [orgRule];
      if (source === "train.json") k.trainFile(["integration"]);
      k.gh.runs = () => [check({ name: "smoke" })];
      k.pr(3, "feature/doc", DOC);
      await k.enqueue(3);
      if (source === "organization workflow") expect((await k.train.ciConfig(REPO, "main")).gates?.ruled).toBe(true);
      else expect(await k.train.namedChecks(REPO, "main")).toContain("integration");

      k.gh.unreadable = [...unreadable];
      k.clock.ms += 20 * 60_000;
      const train = restart ? k.restarted() : k.train;
      await runQueued(k, train);
      expect(merges(k)).toEqual([]);
      expect(k.change(3).state).toBe("ci_failed");
    });
  }
}

// What a restarted train merges is what one that kept running does, however the requirements were read before and now.
// `integration` is the classic protection's: once GitHub listed it, no merge without it.
for (const [before, saved] of [["nothing", undefined], ["an incomplete set", ["contexts"]], ["a complete set", []]] as const) {
  for (const [now, unreadable] of [
    ["everything", []],
    ["all but the classic contexts", ["contexts"]],
    ["all but the rules", ["rules"]],
    ["all but train.json", ["train.json"]],
    ["nothing", ["contexts", "rules", "workflows", "train.json"]],
  ] as const) {
    for (const reports of ["a commit status", "a check run"]) {
      test(`${before} read before, ${now} now, another required check green as ${reports}: a restarted train merges what a running one does`, async () => {
        const merged: string[][] = [];
        for (const restart of [false, true]) {
          const k = kit({ ciTimeoutMs: 120_000 });
          k.gh.required = ["smoke"];
          k.gh.classicChecks = ["integration"];
          if (saved) {
            k.gh.unreadable = [...saved];
            await k.train.namedChecks(REPO, "main");
            k.clock.ms += 20 * 60_000;
          }
          k.gh.unreadable = [...unreadable];
          k.gh.runs = () => (reports === "a check run" ? [check({ name: "smoke" })] : []);
          if (reports === "a commit status") k.gh.provider = () => [["smoke", "success"]];
          k.pr(3, "feature/doc", DOC);
          await k.enqueue(3);
          await runQueued(k, restart ? k.restarted() : k.train);
          merged.push(merges(k));
        }
        expect(merged[1]).toEqual(merged[0]!);
        const listed = saved?.length === 0 || !(unreadable as readonly string[]).includes("contexts");
        if (listed) expect(merged[0]).toEqual([]);
      });
    }
  }
}

test("an empty saved rules list cannot hide a pending required status when the next rules request fails", async () => {
  for (const restart of [false, true]) {
    const k = kit({ ciTimeoutMs: 120_000 });
    k.gh.classicChecks = ["smoke"];
    k.gh.unreadable = ["contexts"];
    await k.train.ciConfig(REPO, "main");
    k.clock.ms += 20 * 60_000;
    k.gh.required = ["integration"];
    k.gh.unreadable = ["rules"];
    k.gh.runs = () => [check({ name: "smoke" })];
    k.gh.provider = () => [["integration", "pending"]];
    k.pr(3, "feature/doc", DOC);
    await k.enqueue(3);
    await runQueued(k, restart ? k.restarted() : k.train);
    expect(merges(k)).toEqual([]);
    expect(k.change(3).state).toBe("ci_failed");
  }
});

// Isolate each refresh on its own base. A zero timeout gives the real CI decision after one poll.
const refreshes = ["", "contexts", "branch"].flatMap((branch) =>
  ["", "omit-rules", "rules"].flatMap((rules) =>
    ["", "omit-workflows", "deny-workflows"].flatMap((workflows) =>
      ["empty-settings", "", "deny-settings"].map((file) => [branch, rules, workflows, file].filter(Boolean)))));

for (const saved of ["nothing", "empty", "partial", "full"]) {
  test(`only fresh sources can narrow the statuses judged (previous read: ${saved})`, async () => {
    for (const restart of [false, true]) {
      const k = kit({ ciTimeoutMs: 0 });
      k.pr(3, "feature/doc", DOC);
      const change = await k.enqueue(3);
      if (saved !== "nothing") {
        k.gh.classicChecks = saved === "full" ? ["smoke"] : [];
        k.gh.required = saved === "empty" ? [] : ["integration"];
        k.gh.unreadable = saved === "partial" ? ["contexts"] : [];
        for (const i of refreshes.keys()) await k.train.namedChecks(REPO, `base-${i}`);
        // Force a refresh even while the old train.json would still be cached.
        k.train.ciConfigs.clear();
      }
      const train = restart ? k.restarted() : k.train;
      k.gh.classicChecks = ["smoke"];
      k.gh.required = ["integration"];
      k.gh.runs = () => [check({ name: "smoke" })];
      for (const [i, unreadable] of refreshes.entries()) {
        const base = `base-${i}`;
        k.gh.unreadable = unreadable;
        const why = JSON.stringify({ saved, restart, unreadable });
        const decide = async () => (await train.waitCi(change, REPO, change.headSha, base, undefined, [])).kind;
        k.gh.provider = () => [["integration", "pending"]];
        expect(await decide(), why).toBe("timeout");
        // Even a requirement that hasn't reported yet blocks as soon as either read named it.
        if (saved === "partial" || saved === "full" || !(unreadable.includes("rules") || unreadable.includes("omit-rules"))) {
          k.gh.provider = () => [];
          expect(await decide(), why).toBe("timeout");
        }
        // An absent train.json is a successful read of an empty configuration.
        const complete = unreadable.every((part) => part === "empty-settings");
        k.gh.provider = () => [["integration", "success"], ["other", "pending"]];
        expect(await decide(), why).toBe(complete ? "green" : "timeout");
      }
    }
  });
}

test("a complete read replaces removed requirements even if the next read after restart fails", async () => {
  const k = kit({ ciTimeoutMs: 120_000 });
  k.gh.classicChecks = ["integration"];
  k.gh.required = ["unit"];
  k.gh.moreRules = [orgRule];
  k.trainFile(["external"]);
  expect(await k.train.namedChecks(REPO, "main")).toEqual(["integration", "unit", "external"]);
  k.gh.classicChecks = [];
  k.gh.required = ["smoke"];
  k.gh.moreRules = [];
  k.trainFile([]);
  k.clock.ms += 20 * 60_000;
  expect(await k.train.namedChecks(REPO, "main")).toEqual(["smoke"]);
  k.gh.runs = () => [check({ name: "smoke" })];
  k.pr(3, "feature/doc", DOC);
  await k.enqueue(3);
  k.gh.unreadable = ["rules", "train.json"];
  const train = k.restarted();
  expect(await train.namedChecks(REPO, "main")).toEqual(["smoke"]);
  await runQueued(k, train);
  expect(merges(k)).toEqual(["merge #3"]);
});

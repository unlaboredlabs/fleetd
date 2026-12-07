// Who merges a bot's PRs, as the train enforces it: where people merge, a PR is reviewed and kept up to date but never
// merged, with no `hold` label; the lead hears once per reviewed green patch; a merge on GitHub is recorded; a PR whose
// every file matches a merges-itself rule merges all the same, and one touching an always-a-person rule never does.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { trainFacts } from "../src/hub/train/digest.ts";
import { leadTrainLines, PEOPLE_MERGE_LINE } from "../src/hub/train/digest_lines.ts";
import { DEFAULT_RISK_RULES } from "../src/hub/train/merge_rules.ts";
import { changeNext, HELD, PEOPLE } from "../src/hub/train/notes.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { git, Kit, REPO } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
setDefaultTimeout(30_000);

/** A kit whose bot people merge, by the default risk rules. */
const peopleKit = () => {
  const k = new Kit();
  kits.push(k);
  k.host.who = { merges: "people", rules: DEFAULT_RISK_RULES };
  return k;
};

const merges = (k: Kit) => k.gh.log.filter((l) => l.startsWith("merge #"));
const wakesWith = (k: Kit, words: string) => k.host.wakes.filter((w) => w.includes(words));
const digest = (k: Kit, peopleMerge: boolean) => leadTrainLines({ ...trainFacts(k.train.records, () => true), peopleMerge }).join("\n");

/** `n` passes of the train a minute apart, whether it takes anything or not. */
async function passes(k: Kit, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    k.clock.ms += 61_000;
    await k.train.step(REPO);
  }
}

test("where people merge, a PR with no label is reviewed, never merged, and the lead hears once per reviewed green patch", async () => {
  const k = peopleKit();
  k.pr(51, "fleetd/T51-x", { "src/x.ts": "export const x = 1;\n" });
  const enqueued = await k.enqueue(51);
  expect(changeNext(enqueued, k.train.peopleMerge(enqueued))).toContain("people merge this bot's PRs");
  await passes(k, 8);
  expect(k.gate.reviewed).toContain(k.change(51).changeId);
  expect(k.change(51)).toMatchObject({ state: "ready", lastError: PEOPLE });
  expect(k.change(51).mergeRule).toBe("waits for a person: people merge this bot's PRs, and src/x.ts matches no merges-itself rule");
  expect(merges(k)).toEqual([]);
  const told = () => wakesWith(k, "reviewed and green");
  expect(told().length).toBe(1);
  expect(told()[0]).toContain("ready for a person to merge on GitHub");
  expect(told()[0]).toContain("pull/51");
  expect(digest(k, true)).toContain(PEOPLE_MERGE_LINE);
  expect(digest(k, true)).toContain(`${k.change(51).changeId} reviewed, for a person to merge`);
  expect(digest(k, true).replace(PEOPLE_MERGE_LINE, "")).not.toContain("queued to merge");
  // More passes and a restart say nothing more.
  const again = k.restarted();
  for (let i = 0; i < 3; i++) {
    k.clock.ms += 61_000;
    await again.step(REPO);
  }
  expect(told().length).toBe(1);
  // Its author pushes a new patch: reviewed again, and said again once.
  git(k.clone, ["checkout", "-q", "fleetd/T51-x"]);
  writeFileSync(join(k.clone, "src/x.ts"), "export const x = 2;\n");
  git(k.clone, ["commit", "-q", "-am", "more"]);
  git(k.clone, ["push", "-q", "origin", "fleetd/T51-x:fleetd/T51-x"]);
  for (let i = 0; i < 6; i++) {
    k.clock.ms += 61_000;
    await again.step(REPO);
  }
  expect(told().length).toBe(2);
  expect(merges(k)).toEqual([]);
});

test("where people merge, a PR touching a migration always waits for a person, even beside docs", async () => {
  const k = peopleKit();
  k.pr(55, "fleetd/T55-x", { "docs/a.md": "a\n", "db/migrations/0002_add.sql": "-- add\n" });
  await k.enqueue(55);
  await passes(k, 8);
  expect(k.change(55)).toMatchObject({ state: "ready", lastError: PEOPLE });
  expect(k.change(55).mergeRule).toBe("waits for a person: db/migrations/0002_add.sql matches the always-a-person rule migrations");
  expect(merges(k)).toEqual([]);
});

test("a PR that turned people-merged while in CI isn't merged at the end of its CI", async () => {
  const k = new Kit();
  kits.push(k);
  k.pr(57, "fleetd/T57-x", { "src/a.ts": "a\n" });
  await k.enqueue(57);
  // Into CI as a fleetd bot's PR; the person switches the bot to people merging while its CI runs.
  k.gh.runs = () => {
    if (k.change(57)?.state === "ci") k.host.who = { merges: "people", rules: DEFAULT_RISK_RULES };
    return [{ id: 1, name: "ci", status: "completed", conclusion: "success", html_url: `https://github.com/${REPO}/actions/runs/1` }];
  };
  await passes(k, 6);
  expect(merges(k)).toEqual([]);
  expect(k.change(57)).toMatchObject({ state: "ready", lastError: PEOPLE });
});

test("two bots on one repo: each PR goes by its own bot's Who merges, and a hold label holds only its own PR", async () => {
  const k = new Kit();
  kits.push(k);
  const other: ProjectRef = { machineId: "devbox", projectId: "shop-2" };
  // storefront's people merge; the other bot on the same repo lets fleetd merge.
  k.host.whoMerges = (r?: ProjectRef) => (r?.projectId === other.projectId ? { merges: "fleetd", rules: DEFAULT_RISK_RULES } : { merges: "people", rules: DEFAULT_RISK_RULES });
  k.pr(61, "fleetd/T61-x", { "src/a.ts": "a\n" });
  k.pr(62, "fleetd/T62-x", { "src/b.ts": "b\n" });
  k.pr(63, "fleetd/T63-x", { "src/c.ts": "c\n" }, { labels: ["hold"] });
  // Its PRs are its own order's.
  const workstream = k.host.workstream.bind(k.host);
  k.host.workstream = (id: string) => (id === "W9" ? { workstreamId: "W9", projectRef: other, hasBrief: true, open: true } : workstream(id));
  for (const n of [62, 63]) k.host.tasks.set(`T${n}`, { ...k.host.tasks.get(`T${n}`)!, projectRef: other, workstreamId: "W9" });
  await k.enqueue(61);
  await k.train.enqueue(other, { taskId: "T62", prUrl: `https://github.com/${REPO}/pull/62` });
  await k.train.enqueue(other, { taskId: "T63", prUrl: `https://github.com/${REPO}/pull/63` });
  await passes(k, 10);
  expect(k.change(62).state).toBe("merged");
  expect(k.change(61)).toMatchObject({ state: "ready", lastError: PEOPLE });
  expect(k.change(63).lastError).toBe(HELD);
  expect(merges(k)).toEqual(["merge #62"]);
});

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_RISK_RULES } from "../src/hub/train/merge_rules.ts";
import { HELD, PEOPLE } from "../src/hub/train/notes.ts";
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
  await k.enqueue(51);
  await passes(k, 3);
  expect(k.gate.reviewed).toContain(k.change(51).changeId);
  expect(k.change(51)).toMatchObject({ state: "ready", lastError: PEOPLE });
  expect(merges(k)).toEqual([]);
  const told = () => wakesWith(k, "reviewed and green");
  expect(told().length).toBe(1);
  expect(told()[0]).toContain("pull/51");
  // More passes and a restart say nothing more.
  const again = k.restarted();
  k.clock.ms += 61_000;
  await again.step(REPO);
  expect(told().length).toBe(1);
  // Its author pushes a new patch: reviewed again, and said again once.
  git(k.clone, ["checkout", "-q", "fleetd/T51-x"]);
  writeFileSync(join(k.clone, "src/x.ts"), "export const x = 2;\n");
  git(k.clone, ["commit", "-q", "-am", "more"]);
  git(k.clone, ["push", "-q", "origin", "fleetd/T51-x:fleetd/T51-x"]);
  for (let i = 0; i < 3; i++) {
    k.clock.ms += 61_000;
    await again.step(REPO);
  }
  expect(told().length).toBe(2);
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

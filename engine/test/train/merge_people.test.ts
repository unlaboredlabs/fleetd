import { expect } from "bun:test";
import { HELD, PEOPLE } from "fleetd/hub/train/notes";
import { setup, peopleMerge, theirs, at, change, db, hubOf, messages, ownTest, pr, reviewed, run, settle, sha } from "./merge_kit.ts";

setup();

// ---- Who merges (the hub's train_who_merges.test.ts): where people merge a bot's PRs, the train reviews each
// and keeps it up to date but merges none with no label, except one whose every file matches a merges-itself rule.

ownTest("where people merge, a PR touching a migration always waits for a person, even beside docs", async ({ a }) => {
  const h = hubOf(a);
  await peopleMerge(a);
  pr(a, 64);
  h.files.set(64, [
    { path: "docs/a.md", status: "added", patch: "@@ -0,0 +1 @@\n+a" },
    { path: "db/migrations/0002_add.sql", status: "added", patch: "@@ -0,0 +1 @@\n+-- add" },
  ]);
  h.runs.set(sha("a", 64), [run("check", "success")]);
  const id = await reviewed(a, 64);
  for (let i = 0; i < 3; i++) await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: PEOPLE, mergeRule: "waits for a person: db/migrations/0002_add.sql always waits for a person" });
  expect(h.merges).toEqual([]);
});

ownTest("a PR whose bot came to people merging while it was in CI isn't merged at the end of its CI", async ({ a }) => {
  const h = hubOf(a);
  pr(a, 66);
  const id = await reviewed(a, 66);
  await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  await peopleMerge(a);
  h.runs.set(sha("a", 66), [run("check", "success")]);
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.merges).toEqual([]);
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: PEOPLE });
  const approvals = () => db.admin`select data from change_history where team_id = ${a} and number = 66 and data ->> 'what' = 'allowed'`;
  expect(await approvals()).toEqual([]);
  h.pulls.set(66, { ...h.pulls.get(66)!, merged: true, state: "closed", merged_by: { login: "dana" } });
  await settle(a);
  expect((await change(a, id)).state).toBe("merged");
  expect(await approvals()).toEqual([]);
});

ownTest("a person merging during the final checks is credited even when the train has entered merging", async ({ a }) => {
  const h = hubOf(a);
  pr(a, 72);
  const id = await reviewed(a, 72);
  await settle(a);
  await peopleMerge(a);
  h.onChecks = (head) => {
    if (head === sha("a", 72)) h.pulls.set(72, { ...h.pulls.get(72)!, merged: true, state: "closed", merged_by: { login: "dana" } });
  };
  h.runs.set(sha("a", 72), [run("check", "success")]);
  await settle(a);
  expect(h.merges).toEqual([]);
  expect(await change(a, id)).toMatchObject({ state: "merged", byHand: true });
  const events = await db.admin<{ data: { what: string; who?: unknown } }[]>`select data from change_history where team_id = ${a} and number = 72 order by seq`;
  expect(events.map((e) => e.data.what)).toEqual(["written", "landed"]);
  expect(events.at(-1)!.data.who).toEqual({ login: "dana" });
});

ownTest("a PR held by its `hold` label or closed while it was in CI isn't merged at the end of its CI", async ({ a }) => {
  const h = hubOf(a);
  pr(a, 67);
  const held = await reviewed(a, 67);
  await settle(a);
  expect((await change(a, held)).state).toBe("ci");
  // The label comes on while CI runs, after the train took it: the merge step reads it again and leaves it in line.
  h.pulls.set(67, { ...h.pulls.get(67)!, labels: [{ name: "Hold" }] });
  h.runs.set(sha("a", 67), [run("check", "success")]);
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.merges).toEqual([]);
  expect(h.tried).toBe(0);
  expect(await change(a, held)).toMatchObject({ state: "ready", lastError: HELD });
  // Once the label is gone it merges, as any held PR does.
  h.pulls.set(67, { ...h.pulls.get(67)!, labels: [] });
  for (let i = 0; i < 3 && (await change(a, held)).state !== "merged"; i++) await settle(a);
  expect(h.merges).toEqual([`#67 at ${sha("a", 67)}`]);
  // Closed while in CI: no merge is tried, and it leaves the train.
  pr(a, 68);
  const closed = await reviewed(a, 68);
  await settle(a);
  expect((await change(a, closed)).state).toBe("ci");
  h.pulls.set(68, { ...h.pulls.get(68)!, state: "closed" });
  h.runs.set(sha("a", 68), [run("check", "success")]);
  const tried = h.tried;
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.tried).toBe(tried);
  expect(await change(a, closed)).toMatchObject({ state: "abandoned", lastError: "its PR was closed" });
});

/** PR `n` held by its label, reviewed and green, after four hours in which main moved on: left at its head, and said once. */
async function heldFor4Hours(a: string, n: number, time: { ms: number }): Promise<string> {
  const h = hubOf(a);
  pr(a, n, { labels: [{ name: "hold" }] });
  h.runs.set(sha("a", n), [run("check", "success")]);
  const id = await reviewed(a, n);
  h.stale.add(n);
  let told = 0;
  for (let i = 0; i < 5; i++) {
    if (i > 0) time.ms += 61 * 60_000;
    await settle(a);
    told += await heldTold(a);
  }
  expect(h.updates).toEqual([]);
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: HELD, headSha: sha("a", n) });
  expect(told).toBe(1);
  return id;
}
/** How often the lead heard, since this was last asked, that a PR is reviewed and green, and held by its label. */
const heldTold = async (a: string) => (await db.admin<{ text: string }[]>`delete from lead_triggers where team_id = ${a} returning trigger ->> 'text' as text`).filter((r) => r.text.includes("held by its `hold` label")).length;

ownTest("a held PR isn't brought up to date while main moves on; with the label off it is, and is tested there before it merges", async ({ a, time }) => {
  const h = hubOf(a);
  const id = await heldFor4Hours(a, 121, time);
  // The label comes off: brought up to date with the main of now, whose checks haven't run yet, so it isn't merged.
  h.pulls.set(121, { ...h.pulls.get(121)!, labels: [] });
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.updates).toEqual(["#121 rebase"]);
  expect(h.merges).toEqual([]);
  expect(await change(a, id)).toMatchObject({ state: "ci", headSha: sha("b", 121) });
  // Green on that main, it merges at that head.
  h.runs.set(sha("b", 121), [run("check", "success")]);
  for (let i = 0; i < 3 && h.merges.length === 0; i++) await settle(a);
  expect(h.merges).toEqual([`#121 at ${sha("b", 121)}`]);
  expect(h.updates).toEqual(["#121 rebase"]);
  expect((await change(a, id)).state).toBe("merged");
});

ownTest("a held PR that conflicts with main goes back to its writer once the label is off", async ({ a, time }) => {
  const h = hubOf(a);
  const id = await heldFor4Hours(a, 122, time);
  const before = messages.length;
  h.pulls.set(122, { ...h.pulls.get(122)!, labels: [], mergeable_state: "dirty" });
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("needs_rebase");
  expect(messages.slice(before).filter((m) => m.taskId === at[a]!.author && m.text.includes("it conflicts with its base"))).toHaveLength(1);
  expect(h.updates).toEqual([]);
  expect(h.merges).toEqual([]);
});

ownTest("a held PR its writer pushes to is reviewed and held at its new head, and one a person merges is still brought up to date", async ({ a, b, time }) => {
  const h = hubOf(a);
  const id = await heldFor4Hours(a, 123, time);
  h.stale.delete(123);
  h.heads.set(sha("b", 123), 1123);
  h.pulls.set(123, { ...h.pulls.get(123)!, head: { ...h.pulls.get(123)!.head, sha: sha("b", 123) } });
  h.runs.set(sha("b", 123), [run("check", "success")]);
  await settle(a);
  await reviewed(a, 123);
  for (let i = 0; i < 3; i++) await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: HELD, headSha: sha("b", 123) });
  expect(await heldTold(a)).toBe(1);
  expect(h.updates).toEqual([]);

  const p = hubOf(b);
  const people = await theirs(b, 124);
  p.stale.add(124);
  time.ms += 61 * 60_000;
  await settle(b);
  expect(p.updates).toEqual(["#124 rebase"]);
  p.runs.set(sha("b", 124), [run("check", "success")]);
  for (let i = 0; i < 2; i++) await settle(b);
  expect(await change(b, people)).toMatchObject({ state: "ready", lastError: PEOPLE, headSha: sha("b", 124) });
  expect(p.merges).toEqual([]);
});

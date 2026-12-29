import { expect } from "bun:test";
import type { ChatMessage, PrQueue } from "fleetd/contracts";
import { approvalNote, HELD, PEOPLE } from "fleetd/hub/train/notes";
import { add, chatStates, state as chatStateOf } from "../../src/chat/messages.ts";
import { type Pull } from "../../src/train/host.ts";
import { key, mcpClient } from "../harness.ts";
import { at, calls, change, clock, db, deploysOnly, hubOf, messages, one, ownTest, pr, reviewed, run, setRules, settle, sha, two } from "./merge_kit.ts";

// ---- Who merges (the hub's train_who_merges.test.ts): where people merge a bot's PRs, the train reviews each
// and keeps it up to date but merges none with no label, except one whose every file matches a merges-itself rule.

/** The team's bot comes to people merging its PRs, a new bot's default (NULL), by the default risk rules. */
const peopleMerge = (teamId: string) => db.admin`update project_settings set merges = null where team_id = ${teamId}`;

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
});

ownTest("a PR held by its `hold` label or closed while it was in CI isn't merged at the end of its CI", async ({ a }) => {
  const h = hubOf(a);
  pr(a, 67);
  const held = await reviewed(a, 67);
  await settle(a);
  expect((await change(a, held)).state).toBe("ci");
  // The label comes on while CI runs, after the train took it: the merge step reads it again and leaves it in line.
  h.pulls.set(67, { ...h.pulls.get(67)!, labels: [{ name: "hold" }] });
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

// ---- The Merge button (the hub's merge_button.test.ts): the chat says once that a change is a person's to merge, and
// one press has the train merge it with every check it makes of any other. Leads and agents never press it.

/** Every message in the team's chat, oldest first, and the ones that say a change is ready. */
const inChat = async (teamId: string) => (await db.admin<{ data: ChatMessage }[]>`select data from chat_messages where team_id = ${teamId} order by seq`).map((r) => r.data);
const saidReady = async (teamId: string) => (await inChat(teamId)).filter((m) => m.author === "lead" && m.text.includes("ready to merge:"));
const leadTold = async (teamId: string) => (await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${teamId}`).map((r) => r.text).filter((text) => text.includes("fleetd told them in the chat"));
/** The lead writes in the chat, and whether the chat waits on a person. */
const leadSays = (teamId: string, text: string) => one.service.db.transaction(teamId, (tx) => add(tx, clock, at[teamId]!.projectRef, { author: "lead", text }));
const needsYou = async (teamId: string) => (await one.service.db.transaction(teamId, (tx) => chatStateOf(tx, clock, at[teamId]!.projectRef, false))).needsYou;

/** How many changes the chat's state says wait for a person's merge: read alone, read with every bot's, and as last told to the apps. */
async function toMerge(teamId: string): Promise<(number | undefined)[]> {
  const r = at[teamId]!.projectRef;
  const [alone, all] = await one.service.db.transaction(teamId, async (tx) => [await chatStateOf(tx, clock, r, false), await chatStates(tx, clock, [r])] as const);
  const [told] = await db.admin<{ n: number | null }[]>`select (data #>> '{data,toMerge}')::int as n from events where team_id = ${teamId} and type = 'chat.waiting' order by seq desc limit 1`;
  return [alone.toMerge, all[0]?.toMerge, told?.n ?? undefined];
}

/** A caller of the team's tools: a person on their own device with `role`, or with no `person` a lead's or an agent's key. */
async function presser(teamId: string, role: "read" | "operate" | "admin", person?: string) {
  const [team] = await db.admin<{ name: string }[]>`select name from teams where team_id = ${teamId}`;
  if (person) await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${teamId}, ${person}, ${person === "p_dana" ? "Dana" : "Sam"}, 'owner', 0) on conflict do nothing`;
  const secret = await key(db, teamId, `${role}-${person ?? "agent"}`, person ? { role, human: true, person } : { role });
  const client = await mcpClient([one.httpPort, two.httpPort], team!.name, secret);
  return {
    press: async (number: number) => await client.call<{ asked?: true; refused?: { code: string; message: string } }>("pr_merge", { repo: "acme/web", number }),
    queue: async (number: number) => (await client.call<{ pr: { queue?: PrQueue } }>("pr_get", { repo: "acme/web", number })).pr.queue,
  };
}
/** PR `n` where people merge, reviewed, its checks green unless `conclusion` says otherwise, and looked at a few times. */
async function theirs(teamId: string, n: number, more: Partial<Pull> = {}): Promise<string> {
  await peopleMerge(teamId);
  pr(teamId, n, more);
  hubOf(teamId).runs.set(sha("a", n), [run("check", "success")]);
  const id = await reviewed(teamId, n);
  for (let i = 0; i < 2; i++) await settle(teamId);
  return id;
}

ownTest("the chat says once that a change is ready, and one press merges it in the person's name", async ({ a }) => {
  const h = hubOf(a);
  await peopleMerge(a);
  pr(a, 70, { title: "Add a `sign-up` page" });
  const dana = await presser(a, "operate", "p_dana");
  const id = await reviewed(a, 70);
  // Reviewed, its checks not in: nothing is said and there is nothing to press.
  await settle(a);
  expect(await saidReady(a)).toEqual([]);
  expect((await dana.queue(70))?.canMerge).toBeUndefined();
  expect(await toMerge(a)).toEqual([undefined, undefined, undefined]);
  expect(await dana.press(70)).toMatchObject({ refused: { code: "failed", message: "acme/web#70's checks haven't passed yet." } });

  h.runs.set(sha("a", 70), [run("check", "success")]);
  for (let i = 0; i < 3; i++) await settle(a);
  const [said, ...again] = await saidReady(a);
  expect(again).toEqual([]);
  expect(said!.text).toContain("“Add a sign-up page” is ready to merge: it passed review and its checks.");
  // The card the apps draw the button on, and no answer to anyone's message.
  expect(said!.parts?.some((p) => p.block?.kind === "pr" && p.block.number === 70)).toBe(true);
  expect((said as { addressed?: string[] }).addressed).toEqual([]);
  expect(await leadTold(a)).toHaveLength(1);
  expect(h.merges).toEqual([]);
  // The last word on it is that it waits for a person: a page already open reads it again on this.
  const held = await db.admin<{ data: unknown }[]>`select data -> 'data' as data from events where team_id = ${a} and type = 'change.held' order by seq`;
  expect(held.length).toBeGreaterThan(1);
  expect(held.at(-1)!.data).toMatchObject({ prNumber: 70, heldFor: "person" });

  // Its bot waits on a person in the list until it is pressed.
  expect(await toMerge(a)).toEqual([1, 1, 1]);

  // Only a person who may operate the bot is offered it, and only they can press it.
  expect(await dana.queue(70)).toMatchObject({ canMerge: true });
  for (const [role, person] of [["read", "p_dana"], ["operate"], ["admin"]] as const) {
    const who = await presser(a, role, person);
    expect((await who.queue(70))?.canMerge).toBeUndefined();
    expect(await who.press(70)).toMatchObject({ refused: { code: "forbidden" } });
  }
  expect(calls.pr_merge).toBeUndefined();
  expect((await change(a, id)).mergeAsked).toBeUndefined();

  // What the lead asked about merging it waits until it is merged; its other question goes on waiting.
  await leadSays(a, "https://github.com/acme/web/pull/70 is ready. Do you want to merge it now?");
  expect(await needsYou(a)).toBe(true);

  // Pressed again, by them or by someone else, it is pressed once: the first press stands.
  const sam = await presser(a, "operate", "p_sam");
  expect(await dana.press(70)).toMatchObject({ asked: true });
  expect(await Promise.all([sam.press(70), dana.press(70)])).toMatchObject([{ asked: true }, { asked: true }]);
  const by = (await change(a, id)).mergeAsked!.by;
  expect(by).toMatchObject({ personId: "p_dana", name: "Dana" });
  expect(await toMerge(a)).toEqual([undefined, undefined, undefined]);
  expect(await sam.queue(70)).toMatchObject({ askedBy: by });
  for (let i = 0; i < 4; i++) await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "merged" });
  expect(h.merges).toEqual([`#70 at ${sha("a", 70)}`]);
  expect(await saidReady(a)).toHaveLength(1);
  expect(await needsYou(a)).toBe(false);

  // The record says who pressed, and whom it was merged for.
  const [merged] = await db.admin<{ data: unknown }[]>`select data -> 'data' as data from events where team_id = ${a} and type = 'pr.merged'`;
  expect(merged!.data).toMatchObject({ askedBy: by });
  const lines = await db.admin<{ summary: string; person_id: string | null }[]>`select summary, person_id from audit_log where team_id = ${a} and outcome = 'ok' order by n`;
  expect(lines).toContainEqual({ summary: "Pressed Merge on acme/web#70", person_id: by.personId });
  expect(lines).toContainEqual({ summary: "Merged #70 into acme/web", person_id: by.personId });
  // Nothing left to press.
  expect(await dana.press(70)).toMatchObject({ refused: { code: "not_found" } });
});

ownTest("a press is for the change as it stood: new work is reviewed, said again and needs its own press", async ({ a }) => {
  const h = hubOf(a);
  const id = await theirs(a, 71);
  const dana = await presser(a, "operate", "p_dana");
  // New work lands right after the press, before the train looks again.
  expect(await dana.press(71)).toMatchObject({ asked: true });
  h.heads.set(sha("b", 71), 1071);
  h.pulls.set(71, { ...h.pulls.get(71)!, head: { ...h.pulls.get(71)!.head, sha: sha("b", 71) } });
  h.runs.set(sha("b", 71), [run("check", "success")]);
  await settle(a);
  await reviewed(a, 71);
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.merges).toEqual([]);
  expect(await change(a, id)).toMatchObject({ state: "ready", headSha: sha("b", 71), lastError: PEOPLE });
  expect(await saidReady(a)).toHaveLength(2);
  expect(await dana.queue(71)).toMatchObject({ canMerge: true });
  expect((await dana.queue(71))?.askedBy).toBeUndefined();
});

ownTest("a press stays through a rebase that keeps the change as it was, tested again on the new main", async ({ a }) => {
  const h = hubOf(a);
  const id = await theirs(a, 77);
  const dana = await presser(a, "operate", "p_dana");
  expect(await dana.press(77)).toMatchObject({ asked: true });
  // Main moves right after the press, before the train looks again.
  h.stale.add(77);
  await settle(a);
  expect(h.updates).toEqual(["#77 rebase"]);
  expect(h.merges).toEqual([]);
  h.runs.set(sha("b", 77), [run("check", "success")]);
  for (let i = 0; i < 3; i++) await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "merged", headSha: sha("b", 77), mergeAsked: { by: { personId: "p_dana" } } });
  expect(h.merges).toEqual([`#77 at ${sha("b", 77)}`]);
  expect(await saidReady(a)).toHaveLength(1);
});

ownTest("a press never merges a change whose checks fail", async ({ a }) => {
  const h = hubOf(a);
  const id = await theirs(a, 72);
  const dana = await presser(a, "operate", "p_dana");
  h.runs.set(sha("a", 72), [run("check", "failure")]);
  expect(await dana.press(72)).toMatchObject({ asked: true });
  for (let i = 0; i < 4; i++) await settle(a);
  expect(h.merges).toEqual([]);
  expect((await change(a, id)).state).not.toBe("merged");
  // One whose checks turned red while it waited has no Merge.
  const waits = await theirs(a, 73);
  expect(await dana.queue(73)).toMatchObject({ canMerge: true });
  h.runs.set(sha("a", 73), [run("check", "failure")]);
  await settle(a);
  expect((await dana.queue(73))?.canMerge).toBeUndefined();
  expect(await dana.press(73)).toMatchObject({ refused: { code: "failed" } });
  expect((await change(a, waits)).mergeAsked).toBeUndefined();
});

ownTest("a change whose checks went red and then green on the same head can be merged", async ({ a }) => {
  const h = hubOf(a);
  const dana = await presser(a, "operate", "p_dana");
  const held = async () => (await db.admin<{ n: number }[]>`select count(*)::int as n from events where team_id = ${a} and type = 'change.held'`)[0]!.n;
  // Red before anybody was told: said to be ready once green, and it is.
  await peopleMerge(a);
  pr(a, 91);
  h.runs.set(sha("a", 91), [run("check", "failure")]);
  await reviewed(a, 91);
  for (let i = 0; i < 2; i++) await settle(a);
  expect(await saidReady(a)).toHaveLength(0);
  h.runs.set(sha("a", 91), [run("check", "success")]);
  for (let i = 0; i < 2; i++) await settle(a);
  expect(await saidReady(a)).toHaveLength(1);
  expect(await dana.queue(91)).toMatchObject({ canMerge: true });
  // Red after they were told: it has its Merge back once green, an open page hears of it, and the chat doesn't repeat it.
  await theirs(a, 92);
  expect(await saidReady(a)).toHaveLength(2);
  h.runs.set(sha("a", 92), [run("check", "failure")]);
  await settle(a);
  expect((await dana.queue(92))?.canMerge).toBeUndefined();
  expect(await toMerge(a)).toEqual([1, 1, 1]);
  const before = await held();
  h.runs.set(sha("a", 92), [run("check", "success")]);
  for (let i = 0; i < 2; i++) await settle(a);
  expect(await dana.queue(92)).toMatchObject({ canMerge: true });
  expect(await toMerge(a)).toEqual([2, 2, 2]);
  expect(await held()).toBe(before + 1);
  expect(await saidReady(a)).toHaveLength(2);
  expect(await dana.press(92)).toMatchObject({ asked: true });
  for (let i = 0; i < 4; i++) await settle(a);
  expect(h.merges).toHaveLength(1);
});

ownTest("a change on hold has no Merge, and is said to be ready once its hold is off", async ({ a }) => {
  const h = hubOf(a);
  const id = await theirs(a, 74, { labels: [{ name: "hold" }] });
  const dana = await presser(a, "operate", "p_dana");
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: HELD });
  expect(await saidReady(a)).toEqual([]);
  expect((await dana.queue(74))?.canMerge).toBeUndefined();
  expect(await dana.press(74)).toMatchObject({ refused: { message: "acme/web#74 is on hold." } });
  h.pulls.set(74, { ...h.pulls.get(74)!, labels: [] });
  for (let i = 0; i < 2; i++) await settle(a);
  expect(await saidReady(a)).toHaveLength(1);
  expect(await dana.queue(74)).toMatchObject({ canMerge: true });
  // The label put back after the press still holds it.
  expect(await dana.press(74)).toMatchObject({ asked: true });
  h.pulls.set(74, { ...h.pulls.get(74)!, labels: [{ name: "hold" }] });
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.merges).toEqual([]);
});

ownTest("a press doesn't stand in for the approval the base requires: it merges once approved, with no second press", async ({ a }) => {
  const h = hubOf(a);
  setRules(a, true);
  h.decisions.set(78, "REVIEW_REQUIRED");
  const id = await theirs(a, 78);
  const dana = await presser(a, "operate", "p_dana");
  expect(await dana.press(78)).toMatchObject({ asked: true });
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.merges).toEqual([]);
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: approvalNote("acme/web"), mergeAsked: { by: { personId: "p_dana" } } });
  expect((await dana.queue(78))?.canMerge).toBeUndefined();
  h.decisions.set(78, "APPROVED");
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.merges).toEqual([`#78 at ${sha("a", 78)}`]);
});

ownTest("a repo whose checks run on no PR: ready on its review alone, with no word of checks to the person or the lead", async ({ a }) => {
  const h = await deploysOnly(a);
  await peopleMerge(a);
  pr(a, 75);
  await reviewed(a, 75);
  for (let i = 0; i < 2; i++) await settle(a);
  const said = await saidReady(a);
  expect(said).toHaveLength(1);
  expect(said[0]!.text).toContain("is ready to merge: it passed review.");
  expect(said[0]!.text).not.toContain("checks");
  const [told, ...more] = await leadTold(a);
  expect(more).toEqual([]);
  expect(told).toContain("never say its tests or checks passed");
  expect(told).not.toContain("green");
  expect(await (await presser(a, "operate", "p_dana")).press(75)).toMatchObject({ asked: true });
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.merges).toEqual([`#75 at ${sha("a", 75)}`]);
});

for (const [how, end] of [["closed without merging", {}], ["merged on GitHub", { merged: true, merge_commit_sha: sha("c", 76) }]] as const) {
  ownTest(`a change ${how}: what the chat asks about merging it is over, and other questions still wait`, async ({ a }) => {
    await theirs(a, 76);
    await leadSays(a, "Which colour should the button be?");
    await leadSays(a, "Shall I wait, or will you merge #76?");
    const open = async () => (await inChat(a)).filter((m) => m.text.endsWith("?") && !m.parts?.some((p) => p.reply === "info")).map((m) => m.text);
    expect(await open()).toHaveLength(2);
    const h = hubOf(a);
    h.pulls.set(76, { ...h.pulls.get(76)!, state: "closed", ...end });
    for (let i = 0; i < 2; i++) await settle(a);
    expect(await open()).toEqual(["Which colour should the button be?"]);
    expect(await needsYou(a)).toBe(true);
  });
}

// A person's Merge button where people merge a bot's PRs: the chat says once that a change is ready, one press has the
// train merge it with every check it makes of any other, and what the lead asked about merging it waits no more. Leads
// and agents never press it.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Caller } from "../src/hub/api/registry.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { auditLog } from "../src/hub/audit/store.ts";
import { run } from "../src/hub/chat/flow.ts";
import { chat } from "../src/hub/chat/index.ts";
import { asksQuestion } from "../src/hub/chat/rules.ts";
import { queue } from "../src/hub/prs/join.ts";
import { DEFAULT_RISK_RULES } from "../src/hub/train/merge_rules.ts";
import { BLOCKED_PREFIX, HELD, PEOPLE } from "../src/hub/train/notes.ts";
import { ChangeRecords, READY_TO_MERGE, WAIT_PERSON } from "../src/hub/train/records.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { events } from "../src/hub/store/events.ts";
import { readySource, readyText } from "../src/hub/train/ready_text.ts";
import type { Change, ProjectRef } from "../src/shared/contracts.ts";
import { caller, PROJECT as BOT, testHub } from "./hub-helpers.ts";
import { git, Kit, passes, REPO } from "./train_kit.ts";

setDefaultTimeout(30_000);
const DANA = { personId: "P2", name: "Dana" };
let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});

/** A bot whose people merge, with what the chat was told and what of it is over. */
function peopleKit() {
  const k = new Kit();
  kits.push(k);
  k.host.who = { merges: "people", rules: DEFAULT_RISK_RULES };
  const said: string[] = [];
  const over: number[] = [];
  Object.assign(k.host, {
    readyToMerge: (c: Change, title: string, checked: boolean, body?: string | null) => said.push(readyText(c.repo, c.prNumber, title, checked, body)) > 0,
    mergeOver: (_r: ProjectRef, number: number) => void over.push(number),
  });
  return { k, said, over };
}
const merges = (k: Kit) => k.gh.log.filter((l) => l.startsWith("merge #"));
const mergedEvents = (k: Kit) => k.host.events.filter((e) => e.eventType === "pr.merged").map((e) => e.data as { askedBy?: unknown });

const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  return "not refused";
};

test("the chat hears once that a change is ready, and one press merges it in the person's name", async () => {
  const { k, said, over } = peopleKit();
  k.pr(51, "fleetd/T51-x", { "src/x.ts": "export const x = 1;\n" }, { body: "In plain words: The list opens at once.\n\nCaches it." });
  await k.enqueue(51);
  expect(refusal(() => k.train.askMerge(REPO, 51, DANA))).toContain("isn't ready to merge yet");
  await passes(k, 4);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("is ready to merge: it passed review and its checks.");
  expect(said[0]).toStartWith("The list opens at once.\n\n“PR 51”");
  expect(said[0]).toContain('"kind":"pr"');
  // The lead is told it was said, not to say it again.
  expect(k.host.wakes.filter((w) => w.includes("fleetd told them in the chat"))).toHaveLength(1);
  expect(k.train.records.mergeReady(k.change(51))).toBe(true);
  expect(merges(k)).toEqual([]);
  // The last word on it before the press is that it waits for a person: a page already open reads it again on this.
  const held = k.host.events.filter((e) => e.eventType === "change.held");
  expect(held.length).toBeGreaterThan(1);
  expect(held.at(-1)?.data).toMatchObject({ prNumber: 51, heldFor: "person" });

  k.train.askMerge(REPO, 51, DANA);
  // Pressed twice is pressed once.
  expect(k.train.askMerge(REPO, 51, { personId: "P3", name: "Sam" }).mergeAsked?.by).toEqual(DANA);
  expect(queue(k.change(51), 1)).toMatchObject({ askedBy: DANA });
  expect(queue(k.change(51), 1).heldFor).toBeUndefined();
  await passes(k, 6);
  expect(k.change(51).state).toBe("merged");
  expect(merges(k)).toEqual(["merge #51"]);
  expect(k.host.wakes.filter((w) => w.includes("#51 merged") && w.includes("In plain words, from its writer: The list opens at once."))).toHaveLength(1);
  expect(mergedEvents(k)).toMatchObject([{ askedBy: DANA }]);
  expect(over).toEqual([51]);
  expect(said).toHaveLength(1);
});

test("a press is for the change as it stood: new work is reviewed, said again and needs its own press", async () => {
  const { k, said } = peopleKit();
  k.pr(52, "fleetd/T52-x", { "src/x.ts": "export const x = 1;\n" });
  await k.enqueue(52);
  await passes(k, 3);
  k.train.askMerge(REPO, 52, DANA);
  git(k.clone, ["checkout", "-q", "fleetd/T52-x"]);
  writeFileSync(join(k.clone, "src/x.ts"), "export const x = 2;\n");
  git(k.clone, ["commit", "-q", "-am", "more"]);
  git(k.clone, ["push", "-q", "origin", "fleetd/T52-x:fleetd/T52-x"]);
  await passes(k, 6);
  expect(merges(k)).toEqual([]);
  expect(k.change(52)).toMatchObject({ state: "ready", lastError: PEOPLE });
  expect(said).toHaveLength(2);
});

test("a press never merges a change whose checks fail in the train", async () => {
  const { k } = peopleKit();
  k.pr(53, "fleetd/T53-x", { "src/x.ts": "export const x = 1;\n" });
  await k.enqueue(53);
  await passes(k, 3);
  k.gh.runs = () => [{ id: 1, name: "ci", status: "completed", conclusion: "failure", html_url: `https://github.com/${REPO}/actions/runs/1` }];
  k.train.askMerge(REPO, 53, DANA);
  await passes(k, 6);
  expect(merges(k)).toEqual([]);
  expect(k.change(53).state).toBe("ci_failed");
});

test("a change on hold has no Merge, and is said to be ready once its hold is off", async () => {
  const { k, said } = peopleKit();
  k.pr(54, "fleetd/T54-x", { "src/x.ts": "export const x = 1;\n" }, { labels: ["hold"] });
  await k.enqueue(54);
  await passes(k, 3);
  expect(k.change(54).lastError).toBe(HELD);
  expect(said).toEqual([]);
  expect(k.train.records.mergeReady(k.change(54))).toBe(false);
  expect(refusal(() => k.train.askMerge(REPO, 54, DANA))).toContain("is on hold");
  k.gh.pulls.get(54)!.labels = [];
  await passes(k, 3);
  expect(said).toHaveLength(1);
  expect(k.train.records.mergeReady(k.change(54))).toBe(true);
});

test("a repo with no checks: ready on its review alone, with no word of checks to the person or the lead", async () => {
  const { k, said } = peopleKit();
  k.gh.runs = () => [];
  k.pr(55, "fleetd/T55-x", { "x.md": "x\n" });
  await k.enqueue(55);
  await passes(k, 4);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("is ready to merge: it passed review.");
  expect(said[0]).not.toContain("checks");
  const told = k.host.wakes.filter((w) => w.includes("fleetd told them in the chat"));
  expect(told).toHaveLength(1);
  expect(told[0]).toContain("never say its tests or checks passed");
  expect(told[0]).not.toContain("green");
  k.train.askMerge(REPO, 55, DANA);
  await passes(k, 4);
  expect(merges(k)).toEqual(["merge #55"]);
});

/** How many changes the bot's chat says wait for a person's merge, and as it stood at each event the chat follows. */
function counting(k: Kit) {
  const now = () => [...k.train.records.toMerge().values()][0] ?? 0;
  const heard: number[] = [0];
  const append = k.host.appendEvent.bind(k.host);
  k.host.appendEvent = (r, type, summary, data) => {
    append(r, type, summary, data);
    if (type === "change.held" || type === "change.state") heard.push(now());
  };
  return { now, heard: () => heard.at(-1) };
}

test("a change counts as a person's to merge from the moment it is ready until the press, and the chat hears of both", async () => {
  const { k } = peopleKit();
  const count = counting(k);
  k.pr(57, "fleetd/T57-x", { "src/x.ts": "export const x = 1;\n" });
  await k.enqueue(57);
  expect(count.now()).toBe(0);
  await passes(k, 4);
  expect([count.now(), count.heard()]).toEqual([1, 1]);
  k.train.askMerge(REPO, 57, DANA);
  expect([count.now(), count.heard()]).toEqual([0, 0]);
  await passes(k, 6);
  expect(k.change(57).state).toBe("merged");
  expect([count.now(), count.heard()]).toEqual([0, 0]);
});

test("one whose checks go red is no longer a person's to merge, and is again once they are green", async () => {
  const { k } = peopleKit();
  const count = counting(k);
  k.pr(58, "fleetd/T58-x", { "src/x.ts": "export const x = 1;\n" });
  await k.enqueue(58);
  await passes(k, 4);
  const green = k.gh.runs;
  k.gh.runs = () => [{ id: 1, name: "ci", status: "completed", conclusion: "failure", html_url: `https://github.com/${REPO}/actions/runs/1` }];
  await passes(k, 4);
  expect([count.now(), count.heard()]).toEqual([0, 0]);
  k.gh.runs = green;
  await passes(k, 4);
  expect([count.now(), count.heard()]).toEqual([1, 1]);
});

test("one closed without merging is no longer a person's to merge", async () => {
  const { k } = peopleKit();
  const count = counting(k);
  k.pr(59, "fleetd/T59-x", { "src/x.ts": "export const x = 1;\n" });
  await k.enqueue(59);
  await passes(k, 4);
  expect(count.now()).toBe(1);
  k.gh.pulls.get(59)!.state = "closed";
  await passes(k, 6);
  expect([count.now(), count.heard()]).toEqual([0, 0]);
});

for (const [how, end] of [
  ["closed without merging", {}],
  ["merged on GitHub", { mergedAt: true }],
] as const) {
  test(`a change ${how}: what the chat asks about merging it is over`, async () => {
    const { k, over } = peopleKit();
    k.pr(56, "fleetd/T56-x", { "src/x.ts": "export const x = 1;\n" });
    await k.enqueue(56);
    await passes(k, 3);
    expect(over).toEqual([]);
    const pull = k.gh.pulls.get(56)!;
    pull.state = "closed";
    if ("mergedAt" in end) Object.assign(pull, { merged: true, mergedAt: new Date(k.clock.ms).toISOString() });
    await passes(k, 6);
    expect(new Set(over)).toEqual(new Set([56]));
  });
}

test("a change whose reviews approved but whose screens need a fix says so", () => {
  const c = { state: "reviewing", reviews: [], position: 0, lastError: `${BLOCKED_PREFIX}checked on screens: the total is cut off` } as unknown as Change;
  expect(queue(c, 1).reason).toBe("checked on screens: the total is cut off");
  expect(queue({ ...c, lastError: `${BLOCKED_PREFIX}2 findings` }, 1).reason).toBeUndefined();
});

test("the ready message asks nothing, whatever the title holds", () => {
  for (const title of ["Add a sign-up page", "Why is it slow?", "Fix `x` [see](https://example.com)", "Should we\nmerge?", ""]) {
    const text = readyText("acme/web", 7, title);
    expect(asksQuestion(text)).toBe(false);
    expect(text).toContain("ready to merge");
    expect(text).toContain('"number":7');
  }
});

test("once a PR is merged, what the lead asked about merging it waits no more, and other questions still do", () => {
  const { hub, clock } = testHub();
  const waiting = () => chat(hub).waitingPage(BOT, undefined, undefined, 50).messages.map((m) => m.text);
  const url = "https://github.com/acme/web/pull/7";
  const say = (text: string) => {
    clock.ms += 1000;
    chat(hub).add(BOT, { author: "lead", text });
  };
  chat(hub).add(BOT, { author: "human", text: "Add the button." });
  say(`${url} is ready. Do you want to merge it now?`);
  say("Which colour should the button be?");
  say("Shall I hold #8 until you merge it?");
  expect(waiting()).toHaveLength(3);
  // The banner and the dot of one that asked for a look go with it.
  const nudged = chat(hub).add(BOT, { author: "lead", text: `Should I wait, or will you merge ${url}?`, nudge: "a pull request to merge" }).message.messageId;
  const nudges = () => (chat(hub).state(BOT, false).nudges ?? []).map((n) => n.messageId);
  expect(nudges()).toEqual([nudged]);
  chat(hub).mergeOver(BOT, 7, url);
  expect(waiting()).toEqual(["Which colour should the button be?", "Shall I hold #8 until you merge it?"]);
  expect(nudges()).toEqual([]);
  const c = { repo: "acme/web", changeId: "X1", patchId: "p1" } as Change;
  chat(hub).add(BOT, { author: "lead", text: readyText("acme/web", 9, "Add search"), source: readySource(c) });
  expect(waiting()).toHaveLength(2);
});

test("only a person who may operate the bot can press Merge: a viewer, a lead and an agent are refused", async () => {
  const { hub } = testHub();
  const tools = new Registry();
  registerAll(tools);
  const records = new ChangeRecords(hub.db);
  records.ensureTrain("acme/web", BOT, hub.clock.now());
  const at = new Date(hub.clock.now()).toISOString();
  const c = records.create({ changeId: "", projectRef: BOT, repo: "acme/web", prNumber: 7, prUrl: "https://github.com/acme/web/pull/7", branch: "fleetd/x",
    headSha: "b".repeat(40), patchId: "c".repeat(40), state: "ready", reviews: [], position: 0, lastError: PEOPLE, createdAt: at, updatedAt: at } as unknown as Change);
  records.startWait(c, WAIT_PERSON, c.patchId!, hub.clock.now(), READY_TO_MERGE);
  const press = async (who: Caller) => {
    const out = await tools.call(hub, who, "pr_merge", { repo: "acme/web", number: 7 });
    return "error" in out ? (out.error.kind === "tool" ? out.error.error.code : "error") : "asked";
  };
  expect(await press(caller("read", true, DANA))).toBe("forbidden");
  expect(await press(caller("operate"))).toBe("forbidden");
  expect(await press(caller("admin"))).toBe("forbidden");
  expect(records.get(c.changeId)?.mergeAsked).toBeUndefined();
  expect(await press(caller("operate", true, DANA))).toBe("asked");
  expect(records.get(c.changeId)?.mergeAsked).toMatchObject({ by: DANA, patchId: c.patchId });
  expect(auditLog(hub).list({}).events.map((e) => e.summary)).toContain("Pressed Merge on acme/web#7");
});

test("the bot's chat state says how many changes wait for a person's merge, and tells the apps when that moves", async () => {
  const { hub } = testHub();
  void run(hub);
  const records = new ChangeRecords(hub.db);
  records.ensureTrain("acme/web", BOT, hub.clock.now());
  const at = new Date(hub.clock.now()).toISOString();
  const c = records.create({ changeId: "", projectRef: BOT, repo: "acme/web", prNumber: 7, prUrl: "https://github.com/acme/web/pull/7", branch: "fleetd/x",
    headSha: "b".repeat(40), patchId: "c".repeat(40), state: "ready", reviews: [], position: 0, lastError: PEOPLE, createdAt: at, updatedAt: at } as unknown as Change);
  const toMerge = () => chat(hub).state(BOT, false).toMerge;
  const told = () => events(hub).page(0, ["chat.waiting"]).events.map((e) => (e.data as { toMerge?: number }).toMerge);
  const say = () => events(hub).append({ at, type: "change.held", machineId: BOT.machineId, projectId: BOT.projectId, summary: "", data: {} });
  const heard = async (n: number) => {
    for (let i = 0; i < 100 && told().length < n; i++) await Bun.sleep(10);
    return told();
  };
  expect(toMerge()).toBeUndefined();
  records.startWait(c, WAIT_PERSON, c.patchId!, hub.clock.now(), READY_TO_MERGE);
  expect(toMerge()).toBe(1);
  say();
  expect(await heard(1)).toEqual([1]);
  records.endWait(c.changeId, WAIT_PERSON);
  say();
  expect(await heard(2)).toEqual([1, undefined]);
  expect(toMerge()).toBeUndefined();
  hub.shutdown.abort();
});

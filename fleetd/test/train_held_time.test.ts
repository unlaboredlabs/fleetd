// Held changes: their own time (`change.held`, apart from `change.queue`), and the 2-hour wake to the lead.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TimeBreakdownOutput, TimeSpansOutput } from "../src/shared/contracts.ts";
import { foldSome } from "../src/hub/metrics/pipeline_store.ts";
import { closePrefix } from "../src/hub/time/ingest.ts";
import { answer } from "../src/hub/time/reads.ts";
import { write } from "../src/hub/time/store.ts";
import { REVIEW_MARK } from "../src/hub/reviews/people_rules.ts";
import { HELD, PEOPLE } from "../src/hub/train/notes.ts";
import { TRAIN_MARK } from "../src/hub/train/github.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import { git, Kit, passes, PROJECT, REPO } from "./train_kit.ts";

setDefaultTimeout(30_000);
const kits: Kit[] = [];
afterEach(() => {
  for (const k of kits.splice(0)) k.done();
});

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Only the 2-hour hold-escalation wakes (not the one-time "reviewed and green" notice). */
const holdAsks = (wakes: string[]) => wakes.filter((w) => w.includes("Merge it if a person has said to (`change_enqueue` with hold: false)"));

/** The change's spans in minutes, checking they follow each other with no gap or overlap. */
function laneOf(k: Kit, began: number, changeId?: string) {
  const prefix = changeId ? `change/${changeId}/` : "change/";
  const spans = k.host.spans.filter((s) => String(s.srcKey).startsWith(prefix)) as { srcKey: string; kind: string; startMs: number; endMs?: number }[];
  expect(new Set(spans.map((s) => s.srcKey)).size).toBe(spans.length);
  let at = began;
  for (const s of spans) {
    expect(s.startMs).toBe(at);
    at = s.endMs ?? k.clock.ms;
  }
  expect(spans.slice(0, -1).every((s) => s.endMs !== undefined)).toBe(true);
  expect(at).toBe(k.clock.ms);
  return spans.map((s) => [s.kind, ((s.endMs ?? k.clock.ms) - s.startMs) / MIN] as [string, number]).filter(([, m]) => m !== 0);
}

test("a ready PR with the hold label records change.held instead of change.queue, and taking hold off returns to queue", async () => {
  const k = new Kit();
  kits.push(k);
  k.pr(7, "fleetd/T7-held", { "a.md": "a\n" }, { labels: ["hold"] });
  await k.enqueue(7);
  const began = k.clock.ms;
  await k.train.step(REPO);
  expect(k.change(7).state).toBe("ready");

  k.clock.ms += 45 * MIN;
  expect(laneOf(k, began)).toEqual([["change.held", 45]]);

  // Restart in the middle keeps the held span continuous.
  const train2 = k.restarted();
  k.clock.ms += 15 * MIN;
  await train2.step(REPO);
  expect(laneOf(k, began)).toEqual([["change.held", 60]]);

  // Removing the hold label ends change.held and lets the PR merge.
  k.gh.pulls.get(7)!.labels = [];
  await train2.step(REPO);
  expect(k.change(7).state).toBe("merged");
  const kinds = laneOf(k, began).map(([kind]) => kind);
  expect(kinds).toContain("change.held");
  expect(laneOf(k, began)[0]).toEqual(["change.held", 60]);
  expect(k.host.spans.every((s) => s.endMs !== undefined)).toBe(true);
});

test("where people merge, a held PR records its hold, and its lead is never asked about it", async () => {
  const k = new Kit();
  kits.push(k);
  k.host.who = { merges: "people", rules: { itself: [], person: [] } };
  k.pr(8, "fleetd/T8-people", { "a.md": "a\n" }, { labels: ["hold"] });
  await k.enqueue(8);
  const began = k.clock.ms;
  await k.train.step(REPO);
  k.clock.ms += 3 * HOUR;
  await k.train.step(REPO);

  const lane = laneOf(k, began);
  expect(lane).toEqual([["change.held", 180]]);
  expect(holdAsks(k.host.wakes)).toEqual([]);
});

test("time_breakdown, time_spans and metric_pipeline keep change.held apart from change.queue", () => {
  const k = new Kit();
  kits.push(k);
  const c = k.db.conn;
  const start = k.clock.ms;
  c.query("INSERT INTO metric_merges (repo, unit_key, merged_ms, route, change_id, src) VALUES (?, ?, ?, 'train', ?, 'live')").run(
    REPO,
    "X1",
    start + 150 * MIN,
    "X1",
  );
  write(c, { src: "h", srcKey: `change/X1/${start}`, lane: "change:X1", ids: { machineId: "devbox", projectId: "storefront" }, kind: "change.queue", status: "ok", startMs: start, endMs: start + 10 * MIN });
  write(c, { src: "h", srcKey: `change/X1/${start + 10 * MIN}`, lane: "change:X1", ids: { machineId: "devbox", projectId: "storefront" }, kind: "change.held", status: "ok", startMs: start + 10 * MIN, endMs: start + 130 * MIN });
  write(c, { src: "h", srcKey: `change/X1/${start + 130 * MIN}`, lane: "change:X1", ids: { machineId: "devbox", projectId: "storefront" }, kind: "change.ci", status: "ok", startMs: start + 130 * MIN, endMs: start + 150 * MIN });

  const caller = { keyId: "k", name: "test", prefix: "flt_test", createdAt: new Date(start).toISOString(), grants: [{ role: "admin" as const, machines: "*" as const }] };
  const scope = { kind: "machine" as const, machineId: "devbox" };
  const bd = answer(c, { tool: "time_breakdown", input: { scope, since: new Date(start).toISOString() }, caller, now: start + 200 * MIN }) as TimeBreakdownOutput;
  const pipeline = bd.byCategory.find((x) => x.cat === "pipeline")!;
  const byKind = Object.fromEntries((pipeline.kinds ?? []).map((x) => [x.kind, x.ms / MIN]));
  expect(byKind["change.queue"]).toBe(10);
  expect(byKind["change.held"]).toBe(120);

  const onlyHeld = answer(c, { tool: "time_spans", input: { scope, since: new Date(start).toISOString(), kinds: ["change.held"], limit: 20 }, caller, now: start + 200 * MIN }) as TimeSpansOutput;
  expect(onlyHeld.spans.map((s) => s.kind)).toEqual(["change.held"]);

  foldSome(c, start + 200 * MIN);
  const row = c.query("SELECT queue_ms, ci_ms FROM metric_pipeline WHERE change_id = 'X1'").get() as { queue_ms: number; ci_ms: number };
  expect(row).toEqual({ queue_ms: 10 * MIN, ci_ms: 20 * MIN });
});

test("an older hub closing an open span with an unknown kind code succeeds without throwing", () => {
  const k = new Kit();
  kits.push(k);
  const c = k.db.conn;
  const start = k.clock.ms;
  // Simulate a span persisted by a newer hub with kind code 99 unknown to an older hub.
  c.query(
    `INSERT INTO time_spans (src, src_key, lane, kind, cat, status, start_ms, extra)
     VALUES ('h', 'change/X9/held', 'change:X9', 99, 5, 0, ?1, '{}')`,
  ).run(start);
  expect(() => closePrefix(c, "change/X9/", start + 30 * MIN)).not.toThrow();
  const row = c.query("SELECT end_ms, excl_ms FROM time_spans WHERE src_key = 'change/X9/held'").get() as { end_ms: number; excl_ms: number };
  expect(row).toEqual({ end_ms: start + 30 * MIN, excl_ms: 30 * MIN });
});

test("lead is asked once at 2 hours, not at 1:59, not twice after restart, and not after the label comes off", async () => {
  const k = new Kit();
  kits.push(k);
  k.pr(11, "fleetd/T11-ask", { "a.md": "a\n" }, { labels: ["hold"] });
  k.gh.labelActors.set("11:hold", "alice");
  k.gh.pullEvents.push([11, "labeled", new Date(k.clock.ms).toISOString(), "hold", "alice"]);
  await k.enqueue(11);
  await k.train.step(REPO);

  // 1:59 -> not asked yet.
  k.clock.ms += 2 * HOUR - MIN;
  await k.train.step(REPO);
  expect(holdAsks(k.host.wakes)).toEqual([]);

  // 2:00 -> asked once, one plain line with change, duration, who held it, and choices.
  k.clock.ms += MIN;
  await k.train.step(REPO);
  const asks1 = holdAsks(k.host.wakes);
  expect(asks1).toHaveLength(1);
  expect(asks1[0]).not.toContain("\n");
  expect(asks1[0]).toContain("#11");
  expect(asks1[0]).toContain("2h");
  expect(asks1[0]).toContain("(by alice)");
  expect(asks1[0]).toContain("Merge it if a person has said to (`change_enqueue` with hold: false)");
  expect(asks1[0]).toContain("close it");
  expect(asks1[0]).toContain("why and what ends it");

  // Another pass and a restart do NOT ask a second time.
  k.clock.ms += 30 * MIN;
  await k.train.step(REPO);
  const train2 = k.restarted();
  k.clock.ms += 3 * HOUR;
  await train2.step(REPO);
  expect(holdAsks(k.host.wakes)).toHaveLength(1);

  // Taking the label off before 2 hours means it is never asked.
  k.pr(12, "fleetd/T12-unheld", { "b.md": "b\n" }, { labels: ["hold"] });
  await train2.enqueue(PROJECT, { taskId: "T12", prUrl: `https://github.com/${REPO}/pull/12` });
  await train2.step(REPO);
  k.clock.ms += 1 * HOUR;
  k.gh.pulls.get(12)!.labels = [];
  await train2.step(REPO);
  expect(holdAsks(k.host.wakes).filter((w) => w.includes("#12"))).toEqual([]);
});

test("keeping a hold via PR comment or lead chat note delays the next question by 2 hours, ignoring automated comments", async () => {
  const k = new Kit();
  kits.push(k);
  k.pr(15, "fleetd/T15-renew", { "a.md": "a\n" }, { labels: ["hold"] });
  await k.enqueue(15);
  await k.train.step(REPO);

  // 2:00 -> first ask.
  k.clock.ms += 2 * HOUR;
  await k.train.step(REPO);
  expect(holdAsks(k.host.wakes)).toHaveLength(1);

  // Automated train/review comments do NOT count as keeping the hold.
  k.clock.ms += 10 * MIN;
  k.comment(15, `train status\n\n${TRAIN_MARK}`);
  k.comment(15, `review summary\n\n${REVIEW_MARK}`);
  k.clock.ms += 3 * HOUR;
  await k.train.step(REPO);
  expect(holdAsks(k.host.wakes)).toHaveLength(1);

  // A real PR comment at T = 5:10 renews the hold: next ask comes 2 hours after it, not before.
  const commentAt = k.clock.ms;
  k.comment(15, "Keeping hold until release v2 ships.");
  // Advance 1:59 past commentAt -> not asked yet (even across a restart).
  k.clock.ms = commentAt + 2 * HOUR - MIN;
  const train2 = k.restarted();
  await train2.step(REPO);
  expect(holdAsks(k.host.wakes)).toHaveLength(1);

  // At +2:00 past commentAt -> asked a second time!
  k.clock.ms = commentAt + 2 * HOUR;
  await train2.step(REPO);
  expect(holdAsks(k.host.wakes)).toHaveLength(2);

  // A lead chat note mentioning #15 also keeps the hold for 2 more hours.
  k.clock.ms += 5 * MIN;
  const noteAt = k.clock.ms;
  k.host.leadNotes.push({ atMs: noteAt, text: "Keeping #15 held until migrations finish." });
  k.clock.ms = noteAt + 2 * HOUR - MIN;
  await train2.step(REPO);
  expect(holdAsks(k.host.wakes)).toHaveLength(2);

  k.clock.ms = noteAt + 2 * HOUR;
  await train2.step(REPO);
  expect(holdAsks(k.host.wakes)).toHaveLength(3);
});

/** PR `n` held by its label, reviewed and green, after four hours in which main gained a commit each. */
async function heldFor4Hours(k: Kit, n: number, files: Record<string, string>): Promise<string> {
  k.pr(n, `fleetd/T${n}-held`, files, { labels: ["hold"] });
  const head = (await k.enqueue(n)).headSha;
  await passes(k, 2);
  for (let i = 0; i < 4; i++) {
    k.commitMain({ [`main${i}.md`]: "more\n" });
    k.clock.ms += HOUR;
    await passes(k, 2);
  }
  return head;
}
const updates = (k: Kit) => k.gh.log.filter((l) => /^(rebase|update|merge) #/.test(l));
const saidHeld = (k: Kit) => k.host.wakes.filter((w) => w.includes("held by its `hold` label"));

test("a held PR isn't brought up to date while main moves on; with the label off it is, and is tested there before it merges", async () => {
  const k = new Kit();
  kits.push(k);
  const head = await heldFor4Hours(k, 21, { "a.md": "a\n" });
  expect(updates(k)).toEqual([]);
  expect(k.change(21)).toMatchObject({ state: "ready", lastError: HELD, headSha: head });
  expect(saidHeld(k)).toHaveLength(1);

  // The label comes off: rebased onto the main of now, and its checks run there, done at their third read.
  const main = k.gh.headOf("main")!;
  const seen: string[] = [];
  k.gh.runs = (sha) => {
    if (sha !== head && sha !== "main") seen.push(`${sha} after ${updates(k).join(", ")}`);
    const done = sha === head || seen.length > 2;
    return [{ id: 1, name: "ci", status: done ? "completed" : "in_progress", conclusion: done ? "success" : null, html_url: `https://github.com/${REPO}/actions/runs/1` }];
  };
  k.gh.pulls.get(21)!.labels = [];
  await passes(k, 3);
  const change = k.change(21);
  expect(change.state).toBe("merged");
  expect(change.headSha).not.toBe(head);
  git(k.origin, ["merge-base", "--is-ancestor", main, change.headSha]);
  // Its checks were read on that head, after the rebase and before the merge.
  expect(seen.slice(0, 3)).toEqual(Array(3).fill(`${change.headSha} after rebase #21`));
  expect(updates(k)).toEqual(["rebase #21", "merge #21"]);
});

test("a held PR that conflicts with main goes back to its writer once the label is off", async () => {
  const k = new Kit();
  kits.push(k);
  await heldFor4Hours(k, 22, { "main3.md": "mine\n" });
  expect(k.change(22)).toMatchObject({ state: "ready", lastError: HELD });
  const before = k.host.sends.length;
  k.gh.pulls.get(22)!.labels = [];
  await passes(k, 2);
  expect(updates(k)).toEqual([]);
  expect(k.change(22).state).toBe("needs_rebase");
  expect(k.host.sends.slice(before).filter(([task, text]) => task === "T22" && text.includes("conflicts with main"))).toHaveLength(1);
});

test("a held PR its writer pushes to is read and held at its new head, and one a person merges is still brought up to date", async () => {
  const k = new Kit();
  kits.push(k);
  const head = await heldFor4Hours(k, 23, { "a.md": "a\n" });
  git(k.clone, ["checkout", "-q", "fleetd/T23-held"]);
  writeFileSync(join(k.clone, "a.md"), "b\n");
  git(k.clone, ["commit", "-q", "-am", "more"]);
  git(k.clone, ["push", "-q", "origin", "fleetd/T23-held"]);
  await passes(k, 4);
  const pushed = k.gh.headOf("fleetd/T23-held")!;
  expect(pushed).not.toBe(head);
  expect(k.change(23)).toMatchObject({ state: "ready", lastError: HELD, headSha: pushed });
  expect(saidHeld(k)).toHaveLength(2);
  expect(updates(k)).toEqual([]);

  const p = new Kit();
  kits.push(p);
  p.host.who = { merges: "people", rules: { itself: [], person: [] } };
  p.pr(24, "fleetd/T24-people", { "a.md": "a\n" });
  await p.enqueue(24);
  await passes(p, 2);
  p.commitMain({ "more.md": "more\n" });
  p.clock.ms += HOUR;
  await passes(p, 3);
  expect(updates(p)).toEqual(["rebase #24"]);
  expect(p.change(24)).toMatchObject({ state: "ready", lastError: PEOPLE });
});

test("HubHost.leadNoteAfter finds finalized lead chat notes mentioning the PR", () => {
  const k = new Kit();
  kits.push(k);
  const c = k.db.conn;
  const base = k.clock.ms;
  const insert = (seq: number, ms: number, held: number, msg: Record<string, unknown>) =>
    c.query("INSERT INTO chat_messages (machine_id, project_id, seq, created_ms, held, data) VALUES (?, ?, ?, ?, ?, ?)").run(
      PROJECT.machineId, PROJECT.projectId, seq, ms, held, JSON.stringify(msg),
    );
  const url = `https://github.com/${REPO}/pull/42`;
  // Unrelated message, human message, held message, and streaming message are ignored.
  insert(1, base + 10, 0, { author: "lead", text: "Checking #420 instead" });
  insert(2, base + 20, 0, { author: "human", text: "Holding #42" });
  insert(3, base + 30, 1, { author: "lead", text: "Holding #42" });
  insert(4, base + 40, 0, { author: "lead", state: "streaming", text: "Keeping #42 held" });
  const host = new HubHost({ db: k.db } as never);
  expect(host.leadNoteAfter(PROJECT, 42, url, base)).toBeUndefined();

  // Finalized lead message mentioning #42 is found.
  insert(5, base + 50, 0, { author: "lead", text: "Keeping #42 held until the deploy finishes." });
  expect(host.leadNoteAfter(PROJECT, 42, url, base)).toBe(base + 50);
  expect(host.leadNoteAfter(PROJECT, 42, url, base + 50)).toBeUndefined();
});

test("a hold inside a stack asks once for the lowest held PR, naming how many wait on it", async () => {
  const k = new Kit();
  kits.push(k);
  const urlA = k.pr(20, "fleetd/T20-a", { "a.md": "a\n" }, { labels: ["hold"] });
  const urlB = k.pr(21, "fleetd/T21-b", { "b.md": "b\n" }, { labels: ["hold"] });
  k.pr(22, "fleetd/T22-c", { "c.md": "c\n" });
  await k.train.enqueue(PROJECT, { taskId: "T20", prUrl: urlA });
  await k.train.enqueue(PROJECT, { taskId: "T21", prUrl: urlB, after: [urlA] });
  await k.train.enqueue(PROJECT, { taskId: "T22", prUrl: `https://github.com/${REPO}/pull/22`, after: [urlB] });
  await k.train.step(REPO);

  k.clock.ms += 2 * HOUR;
  await k.train.step(REPO);
  const asks = holdAsks(k.host.wakes);
  expect(asks).toHaveLength(1);
  expect(asks[0]).toContain("#20");
  expect(asks[0]).not.toContain("#21");
  expect(asks[0]).toContain("2 changes wait on it");
});

test("a stack formed by base branches asks once for the lowest held PR", async () => {
  const k = new Kit();
  kits.push(k);
  const urlA = k.pr(30, "fleetd/T30-base", { "a.md": "a\n" }, { labels: ["hold"] });
  const urlB = k.pr(31, "fleetd/T31-top", { "b.md": "b\n" }, { base: "fleetd/T30-base", labels: ["hold"] });
  await k.train.enqueue(PROJECT, { taskId: "T30", prUrl: urlA });
  await k.train.enqueue(PROJECT, { taskId: "T31", prUrl: urlB });
  await k.train.step(REPO);

  k.clock.ms += 2 * HOUR;
  await k.train.step(REPO);
  const asks = holdAsks(k.host.wakes);
  expect(asks).toHaveLength(1);
  expect(asks[0]).toContain("#30");
  expect(asks[0]).not.toContain("#31");
  expect(asks[0]).toContain("1 change waits on it");
});

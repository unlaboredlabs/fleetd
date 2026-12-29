import { expect } from "bun:test";
import type { PrListOutput } from "fleetd/contracts";
import { BASE_MOVED, HELD } from "fleetd/hub/train/notes";
import { enqueue } from "../../src/train/changes.ts";
import { putRevert, toFront } from "../../src/train/records.ts";
import { key, mcpClient } from "../harness.ts";
import { setup, NOW, at, batchPr, calls, change, db, deps, hubOf, messages, moves, one, ownTest, pr, priority, readyTogether, reviewed, run, settle, sha, squashes, two } from "./merge_kit.ts";

setup();

ownTest("only a person's device can mark a PR urgent; removal restores its place even with an urgent GitHub label", async ({ a, b }) => {
  const queue = async (t: string, n: number) => {
    pr(t, n, { labels: n === 31 ? [{ name: "urgent" }] : [] });
    return (await enqueue(deps, one.service, t, at[t]!.projectRef, { prUrl: `https://github.com/acme/web/pull/${n}`, taskId: at[t]!.author })).changeId;
  };
  const first = await queue(a, 11);
  const second = await queue(a, 31);
  await queue(b, 11);
  const other = await queue(b, 31);
  const h = hubOf(a);
  const [team] = await db.admin<{ name: string }[]>`select name from teams where team_id = ${a}`;
  const client = async (secret: string) => mcpClient([two.httpPort], team!.name, secret);
  const agent = await client(await key(db, a, "agent", { role: "admin" }));
  const shared = await client(await key(db, a, "shared", { role: "admin", human: true }));
  const target = { repo: "acme/web", number: 31 };
  for (const caller of [agent, shared]) {
    expect(await caller.call("pr_priority", { ...target, urgent: true })).toMatchObject({ refused: { code: "forbidden", message: "Only a person may mark a PR urgent." } });
  }
  expect(calls.pr_priority).toBeUndefined();
  const listed = async () => (await agent.call<PrListOutput>("pr_list", { projectRef: at[a]!.projectRef })).prs.find((row) => row.number === 31);
  expect(await listed()).toMatchObject({ queue: { position: 1 } });
  const before = await change(a, second);
  expect(before.urgent).toBeUndefined();
  await priority(a, 31);
  const wrong = await client(await key(db, a, "elsewhere", { role: "operate", machines: ["m2"], human: true, person: "p_aaaaaaaa" }));
  expect(await wrong.call("pr_priority", { ...target, urgent: false })).toMatchObject({ refused: { code: "forbidden" } });
  expect(await agent.call("pr_get", target)).toMatchObject({ pr: { urgent: true, queue: { position: 0 } } });
  expect(await listed()).toMatchObject({ urgent: true, queue: { position: 0 } });
  expect((await change(a, second)).reviews).toEqual(before.reviews);
  expect((await change(b, other)).urgent).toBeUndefined();
  await priority(a, 31, false);
  expect((await change(a, second)).urgent).toBeUndefined();
  expect(await agent.call("pr_get", target)).toMatchObject({ pr: { queue: { position: 1 } } });
  const restored = await listed();
  expect(restored?.urgent).toBeUndefined();
  expect(restored?.queue?.position).toBe(1);
  const audit = await db.admin<{ person_id: string }[]>`select person_id from audit_log where team_id = ${a} and target = 'acme/web#31' and outcome = 'ok'`;
  expect(audit.map((r) => r.person_id)).toEqual(["p_aaaaaaaa", "p_aaaaaaaa"]);
  await reviewed(a, 11);
  await reviewed(a, 31);
  for (const n of [11, 31]) h.runs.set(sha("a", n), [run("check", "success")]);
  await settle(a);
  expect((await change(a, first)).state).toBe("merged");
  expect(h.merges).toEqual([`#11 at ${sha("a", 11)}`, `#31 at ${sha("a", 31)}`]);
});

ownTest("a failed batch's solo retries: a held urgent PR doesn't stop them; a runnable one takes the next turn without cancelling the retry in CI", async ({ a }) => {
  squashes(a);
  const h = hubOf(a);
  const [x, y] = await readyTogether(a, [32, 33]);
  await settle(a);
  const failed = batchPr(h);
  expect(h.batch).toEqual([32, 33]);
  for (const n of [31, 34]) {
    pr(a, n, { labels: [{ name: "hold" }] });
    h.runs.set(sha("a", n), [run("check", null)]);
  }
  const held = await reviewed(a, 31);
  const urgent = await reviewed(a, 34);
  for (const n of [31, 34]) await priority(a, n);
  h.runs.set(sha("a", 32), [run("check", null)]);
  h.runs.set(h.pulls.get(failed)!.head.sha, [run("check", "failure")]);
  await settle(a);
  expect(h.pulls.get(failed)!.state).toBe("closed");
  expect((await change(a, x!)).state).toBe("ci");
  expect((await change(a, held)).lastError).toBe(HELD);
  // Runnable now: the retry in CI keeps going, and the urgent PR goes before the other retry.
  pr(a, 34);
  await settle(a);
  expect((await change(a, x!)).state).toBe("ci");
  expect((await change(a, urgent)).state).toBe("ready");
  h.runs.set(sha("a", 32), [run("check", "success")]);
  await settle(a);
  expect((await change(a, urgent)).state).toBe("ci");
  expect((await change(a, y!)).state).toBe("ready");
  h.runs.set(sha("a", 34), [run("check", "success")]);
  await settle(a);
  expect(h.merges).toEqual([`#32 at ${sha("a", 32)}`, `#34 at ${sha("a", 34)}`, `#33 at ${sha("a", 33)}`]);
  expect((await change(a, held)).state).toBe("ready");
});

ownTest("merge then verify: a train revert and an urgent PR green at once, the revert merges first", async ({ a }) => {
  await db.admin`update project_settings set merge_mode = 'verify_after' where team_id = ${a}`;
  const h = hubOf(a);
  h.file = { text: JSON.stringify({ ciAtOnce: 2 }) };
  const [ordinary, rollback] = await readyTogether(a, [11, 12]);
  await one.service.db.transaction(a, async (tx) => {
    await putRevert(tx, "acme/web", sha("c", 1), "test", sha("d", 2), 12, NOW);
    await toFront(tx, rollback!);
  });
  await priority(a, 11);
  for (const n of [11, 12]) h.runs.set(sha("a", n), [run("check", null)]);
  await settle(a);
  for (const id of [ordinary, rollback]) expect((await change(a, id!)).state).toBe("ci");
  for (const n of [11, 12]) h.runs.set(sha("a", n), [run("check", "success")]);
  await settle(a);
  expect(h.merges).toEqual([`#12 at ${sha("a", 12)}`, `#11 at ${sha("a", 11)}`]);
});

ownTest("ready PRs green on their own heads land as one batch: one CI run on its head, one squash with each trailer, each member closed as merged", async ({ a }) => {
  const h = hubOf(a);
  squashes(a);
  const ids = await readyTogether(a, [30, 31]);
  await settle(a);
  // Built on GitHub: the batch branch with both heads, one PR; both members in CI on its head.
  expect(h.batch).toEqual([30, 31]);
  const opened = batchPr(h);
  const head = h.pulls.get(opened)!.head.sha;
  for (const id of ids) expect((await change(a, id)).state).toBe("ci");
  // Its CI passes; the members' PRs can't be closed at first.
  h.closeFails = true;
  h.runs.set(head, [run("check", "success")]);
  await settle(a);
  expect(h.statuses).toContain(`success ${head}`);
  expect(h.merges.filter((m) => m.startsWith(`#${opened}`))).toEqual([`#${opened} at ${head}`]);
  const message = h.messages.at(-1)!;
  expect(message).toStartWith(`batch: PR 30 (#30); PR 31 (#31) (#${opened})\n\n- #30 PR 30\n- #31 PR 31\n\n`);
  for (const id of ids) expect(message).toContain(`Fleetd-Change: ${id} (${at[a]!.author}, ${at[a]!.workstreamId})`);
  for (const id of ids) expect(await change(a, id)).toMatchObject({ state: "merged", mergedSha: sha("c", opened), lastError: "landed, but its PR is not closed yet: GitHub: GitHub refused (403): Resource not accessible by integration" });
  const events = await db.admin<{ summary: string }[]>`select data ->> 'summary' as summary from events where team_id = ${a} and data ->> 'type' = 'pr.merged'`;
  expect(events.filter((e) => e.summary.endsWith(` in batch #${opened}`))).toHaveLength(2);
  // Closed on a later step, each marked merged: GitHub shows it Closed, its label and comment name the batch's commit.
  h.closeFails = false;
  await settle(a);
  const merged = `Merged by the train in ${sha("c", opened).slice(0, 12)}: the fleetd merge train landed it in batch #${opened} together with`;
  const after = "after one CI run on the batch, so GitHub shows it Closed, not Merged.";
  expect(h.closings.filter((c) => c.startsWith("#30: ") || c.startsWith("#31: "))).toEqual([`#30: ${merged} #31 ${after}`, `#31: ${merged} #30 ${after}`]);
  for (const n of [30, 31]) expect(h.pulls.get(n)!).toMatchObject({ state: "closed", labels: [{ name: "merged" }] });
  expect(h.labelMade).toBe(true);
  for (const id of ids) expect((await change(a, id)).lastError).toBeUndefined();
  expect((await db.admin`select 1 from train_waits where team_id = ${a} and kind = 'batch'`).length).toBe(0);
});

// When GitHub's hourly rate limit is exhausted with a batch in CI, the train must keep its place and carry on once the
// limit renews: `after` is how many more calls GitHub answers once the batch is due to form, or its CI passed.
for (const [when, after] of [["is due to form", 3], ["is due to form", 14], ["passed its CI", 0], ["passed its CI", 9], ["passed its CI", 18]] as const) {
  ownTest(`GitHub's rate limit is spent ${after} calls after a batch ${when}: nothing is read as red, gone or failed, and the batch merges once it lifts`, async ({ a, time }) => {
    const h = hubOf(a);
    squashes(a);
    const ids = await readyTogether(a, [35, 36]);
    const told = messages.length;
    const spend = async () => {
      h.spent = { after, until: time.ms + 20 * 60_000, refused: 0 };
      await settle(a);
      time.ms += 10 * 60_000;
      await settle(a);
      expect(h.spent.refused).toBeGreaterThan(0);
      for (const id of ids) expect(["ready", "rebasing", "ci", "merging", "merged"]).toContain((await change(a, id)).state);
      time.ms = h.spent.until;
    };
    if (when === "is due to form") await spend();
    await settle(a);
    const opened = batchPr(h);
    const head = h.pulls.get(opened)!.head.sha;
    h.runs.set(head, [run("check", "success")]);
    if (when === "passed its CI") await spend();
    // It lifted: no person did anything, and the batch lands, once.
    await settle(a);
    expect(h.merges).toEqual([`#${opened} at ${head}`]);
    for (const id of ids) expect(await change(a, id)).toMatchObject({ state: "merged", mergedSha: sha("c", opened) });
    for (const id of ids) expect((await moves(a, id)).filter((m) => /→(ci_failed|needs_rebase|changes_requested|refused|abandoned)/.test(m))).toEqual([]);
    for (const n of [35, 36]) expect(h.pulls.get(n)!).toMatchObject({ state: "closed", labels: [{ name: "merged" }] });
    expect(messages.slice(told).filter((m) => m.taskId === at[a]!.author)).toEqual([]);
  });
}

ownTest("a batch in CI reads its PR once while no webhook says it changed; what lands it is read then, whatever was kept", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  // GitHub's webhook speaks of the repo (../github/told.test.ts holds what each delivery says).
  await db.admin`insert into github_reads (team_id, repo, subject, told_ms) values (${a}, 'acme/web', 'heard', ${NOW})`;
  const ids = await readyTogether(a, [37, 38]);
  await settle(a);
  const opened = batchPr(h);
  const { head } = h.pulls.get(opened)!;
  h.runs.set(head.sha, [run("check", null)]);
  await settle(a);
  h.pullsRead = [];
  for (let step = 0; step < 4; step++) {
    time.ms += 15_000;
    await settle(a);
  }
  expect(h.pullsRead.filter((n) => n === opened).length).toBeLessThanOrEqual(1);
  // Someone pushes to its branch, and that webhook is lost: green on the commit the train knew, it doesn't land.
  h.pulls.set(opened, { ...h.pulls.get(opened)!, head: { ...head, sha: sha("9", opened) } });
  h.runs.set(head.sha, [run("check", "success")]);
  await settle(a);
  expect(h.merges.filter((m) => m.startsWith(`#${opened} `))).toEqual([]);
  for (const id of ids) expect((await change(a, id)).state).not.toBe("merged");
});

ownTest("a batch whose main moved outside the train during its CI never lands: its PRs go back in line, no failed try, and land as one batch tested on the new main", async ({ a }) => {
  const h = hubOf(a);
  squashes(a);
  const ids = await readyTogether(a, [40, 41]);
  await settle(a);
  const first = batchPr(h);
  const head = h.pulls.get(first)!.head.sha;
  for (const id of ids) expect((await change(a, id)).state).toBe("ci");
  // A person's merge on main while the batch's CI runs; the batch's CI passes on the old main.
  h.stale.add(first);
  h.runs.set(head, [run("check", "success")]);
  await settle(a);
  expect(h.merges).toEqual([]);
  for (const id of ids) expect((await moves(a, id)).filter((m) => m.startsWith("ci→ready"))).toEqual([`ci→ready ${BASE_MOVED}main`]);
  // Its branch went, closing its PR; a new batch formed on the new main, both members in it.
  expect(h.pulls.get(first)!.state).toBe("closed");
  const again = batchPr(h);
  expect(again).not.toBe(first);
  expect(h.batch).toEqual([40, 41]);
  for (const id of ids) expect((await change(a, id)).state).toBe("ci");
  h.runs.set(h.pulls.get(again)!.head.sha, [run("check", "success")]);
  await settle(a);
  expect(h.merges).toEqual([`#${again} at ${h.pulls.get(again)!.head.sha}`]);
  for (const id of ids) expect(await change(a, id)).toMatchObject({ state: "merged", mergedSha: sha("c", again) });
  for (const id of ids) expect((await moves(a, id)).some((m) => m.includes("ci_failed"))).toBe(false);
});

ownTest("a batch whose CI is red sends each member alone; one that conflicts with its base goes back to its author", async ({ a }) => {
  const h = hubOf(a);
  squashes(a);
  pr(a, 34);
  h.conflicts.add(34);
  const [x, y, z] = await readyTogether(a, [32, 33, 34]);
  h.pulls.set(34, { ...h.pulls.get(34)!, mergeable: false });
  const told = messages.length;
  await settle(a);
  expect(h.batch).toEqual([32, 33]);
  expect(await change(a, z!)).toMatchObject({ state: "needs_rebase", lastError: "it conflicts with main" });
  expect(messages.slice(told).filter((m) => m.text.includes("the merge train could not rebase it: it conflicts with main"))).toHaveLength(1);
  const opened = batchPr(h);
  h.runs.set(h.pulls.get(opened)!.head.sha, [run("check", "failure")]);
  await settle(a);
  // Back in line, each alone: merged at its own head, no batch again, the batch PR closed.
  expect(h.pulls.get(opened)!.state).toBe("closed");
  for (let i = 0; i < 10 && (await change(a, y!)).state !== "merged"; i++) await settle(a);
  expect((await change(a, x!)).state).toBe("merged");
  expect((await change(a, y!)).state).toBe("merged");
  expect(h.merges.filter((m) => m.startsWith("#32") || m.startsWith("#33"))).toEqual([`#32 at ${sha("a", 32)}`, `#33 at ${sha("a", 33)}`]);
  expect([...h.pulls.keys()].filter((n) => n >= 100).at(-1)).toBe(opened);
});

import { expect } from "bun:test";
import { CHECKS_START_WAIT_MS } from "fleetd/hub/train/notes";
import { drain } from "./standin.ts";
import { setup, at, calls, change, db, deploysOnly, hubOf, one, ownTest, pr, pushed, reviewed, run, settle, sha, two } from "./merge_kit.ts";

setup();

/** A writer waiting on the train. Its wake and the fallback to its lead are durable, whichever instance steps. */
async function finishWriter(t: string, state = "done") {
  await db.admin`update tasks set state = ${state}, data = data || ${{ state, threadRef: { machineId: "m1", threadId: "w" } }}::jsonb
    where team_id = ${t} and n = ${Number(at[t]!.author.slice(1))}`;
}
const writerWake = async (t: string) => (await db.admin<{ pending_message: string | null }[]>`select pending_message from tasks where team_id = ${t} and n = ${Number(at[t]!.author.slice(1))}`)[0]!.pending_message;
const leadWakes = (t: string) => db.admin`select 1 from lead_triggers where team_id = ${t} and trigger ->> 'text' like '%git commit --amend --no-edit%'`;
const expectRestart = (message: string | null) => {
  expect(message).toContain("base is main");
  expect(message).toMatch(/rebase only if .*conflict/i);
  expect(message?.match(/git commit --amend --no-edit/g)).toHaveLength(1);
  expect(message).toContain("git push --force-with-lease");
};

ownTest("a reviewed CI head missing all checks for 15 minutes wakes its writer once, or its lead if cancelled", async ({ a, b, time }) => {
  for (const t of [a, b]) {
    const h = await deploysOnly(t);
    h.others.set(h.history[0]!, [{ context: "build", state: "success", target_url: "https://ci.example.com/1" }]);
    pr(t, 40);
    await reviewed(t, 40);
    await settle(t);
    await finishWriter(t, t === a ? "done" : "cancelled");
  }
  time.ms += CHECKS_START_WAIT_MS - 1;
  await settle(a, b);
  expect(await writerWake(a)).toBeNull();
  expect(await leadWakes(b)).toHaveLength(0);
  time.ms++;
  for (const i of [one, two]) {
    await db.admin`update jobs set due_at = now() where kind = 'train.step' and team_id in (${a}, ${b})`;
    await drain([i]);
  }
  expectRestart(await writerWake(a));
  expect(await writerWake(a)).toContain(`The last check seen was build (ci.example.com), on ${sha("d", 1).slice(0, 12)}.`);
  expect(await leadWakes(a)).toHaveLength(0);
  expect(await writerWake(b)).toBeNull();
  expect(await leadWakes(b)).toHaveLength(1);
  expect(hubOf(a).tried).toBe(0);
  // A subsequent manual run on the same head mustn't earn a second message.
  const h = hubOf(a);
  h.runs.set(sha("a", 40), [run("build", "success")]);
  h.refuse.set(40, 'Required status check "build" is expected.');
  await settle(a);
  time.ms += CHECKS_START_WAIT_MS;
  await settle(a);
  expectRestart(await writerWake(a));
  expect(h.merges).toEqual([]);
});

ownTest("a green manual run but a required PR check still expected for 15 minutes wakes the writer once without repeating green", async ({ a, time }) => {
  const h = hubOf(a);
  const head = sha("a", 41);
  pr(a, 41);
  const id = await reviewed(a, 41);
  await settle(a);
  await finishWriter(a);
  // Count from GitHub's first refusal, even if the apparently green runs took a while.
  time.ms += 12 * 60_000;
  h.headRuns.set(head, [{ id: 1, event: "workflow_dispatch", status: "completed", conclusion: "success" }]);
  h.runs.set(head, [run("build", "success")]);
  h.refuse.set(41, 'Required status check "build" is expected.');
  await settle(a);
  time.ms += CHECKS_START_WAIT_MS - 1;
  await settle(a);
  expect(await writerWake(a)).toBeNull();
  time.ms++;
  await settle(a);
  expectRestart(await writerWake(a));
  expect(await writerWake(a)).toContain("build");
  time.ms += 5 * 60_000;
  await settle(a);
  expectRestart(await writerWake(a));
  expect(h.statuses.filter((s) => s === `success ${head}`)).toHaveLength(1);
  expect(h.merges).toEqual([]);
  h.refuse.clear();
  time.ms += 5 * 60_000;
  await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

for (const merged of [false, true]) {
  ownTest(`PR-only required test on another head (${merged ? "merged" : "open"} PR)`, async ({ a, time }) => {
    const h = hubOf(a);
    h.required = ["test"];
    h.history = [sha("d", 1), sha("d", 2)];
    pr(a, 43, merged ? { state: "closed", merged: true } : {});
    h.runs.set(sha("a", 43), [run("test", "success")]);
    // A merged one's head is among the repo's pushes.
    if (merged) h.pushes.set(sha("a", 43), time.ms);
    await db.admin`insert into train_main_ci (team_id, repo, base) values (${a}, 'acme/web', 'main') on conflict (team_id, repo) do update set base = 'main'`;
    pr(a, 44);
    const id = await reviewed(a, 44);
    await settle(a);
    await finishWriter(a);
    time.ms += CHECKS_START_WAIT_MS;
    await settle(a);
    expect((await change(a, id)).state).toBe("ci");
    expectRestart(await writerWake(a));
  });
}

ownTest("hold removed after deadline", async ({ a, time }) => {
  const h = hubOf(a);
  h.required = ["test"];
  h.history = [sha("d", 1)];
  h.runs.set(h.history[0]!, [run("test", "success")]);
  pr(a, 45, { labels: [{ name: "hold" }] });
  const id = await reviewed(a, 45);
  await settle(a);
  await finishWriter(a);
  time.ms += CHECKS_START_WAIT_MS;
  await settle(a);
  time.ms += 16 * 60_000;
  await settle(a);
  expect((await change(a, id)).state).toBe("ready");
  expect(await writerWake(a)).toBeNull();
  h.pulls.get(45)!.labels = [];
  time.ms += 60_000;
  await settle(a);
  time.ms += CHECKS_START_WAIT_MS;
  await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  expectRestart(await writerWake(a));
});

ownTest("same green head after a long run and 15 minutes of refusals", async ({ a, time }) => {
  const h = hubOf(a);
  const head = sha("a", 47);
  pr(a, 47);
  await reviewed(a, 47);
  await settle(a);
  await finishWriter(a);
  h.runs.set(head, [run("test", null)]);
  await settle(a);
  time.ms += 35 * 60_000;
  h.headRuns.set(head, [{ id: 1, event: "workflow_dispatch", status: "completed", conclusion: "success" }]);
  h.runs.set(head, [run("test", "success")]);
  h.refuse.set(47, 'GitHub refused (405): Required status check "test" is expected.');
  await settle(a);
  time.ms += CHECKS_START_WAIT_MS;
  await settle(a);
  expectRestart(await writerWake(a));
  time.ms += 15_000;
  await settle(a);
  expect(h.statuses.filter((s) => s === `success ${head}`)).toHaveLength(1);
  // The writer's amended head still needs its own green status before GitHub will merge it.
  pushed(a, 47);
  h.refuse.clear();
  await settle(a);
  h.runs.set(sha("b", 47), [run("test", "success")]);
  await settle(a);
  expect(h.statuses.filter((s) => s === `success ${sha("b", 47)}`)).toHaveLength(1);
  expect(h.merges).toEqual([`#47 at ${sha("b", 47)}`]);
});

ownTest("queued workflows without jobs, slow checks and a pending required check never ask for a new push", async ({ a, b, time }) => {
  for (const t of [a, b]) {
    const h = hubOf(t);
    h.history = [sha("d", 1)];
    h.runs.set(h.history[0]!, [run("test", "success")]);
    pr(t, 42);
    await reviewed(t, 42);
    await settle(t);
    await finishWriter(t);
  }
  const head = sha("a", 42);
  time.ms += CHECKS_START_WAIT_MS - 1;
  await settle(a, b);
  hubOf(a).headRuns.set(head, [{ id: 1, status: "queued" }]);
  hubOf(b).runs.set(head, [{ ...run("test", null), status: "queued" }]);
  time.ms++;
  await settle(a, b);
  hubOf(a).runs.set(head, [run("manual", "success")]);
  hubOf(a).refuse.set(42, 'Required status check "build" is expected.');
  hubOf(b).runs.set(head, [run("test", "success")]);
  hubOf(b).refuse.set(42, 'Required status check "build" is in progress.');
  await settle(a, b);
  time.ms += CHECKS_START_WAIT_MS;
  await settle(a, b);
  for (const t of [a, b]) {
    expect(await writerWake(t)).toBeNull();
    expect(await leadWakes(t)).toHaveLength(0);
    expect(hubOf(t).merges).toEqual([]);
  }
});

ownTest("a clean re-review while CI is empty wakes the writer for the rebased head", async ({ a, time }) => {
  const h = hubOf(a);
  pr(a, 48);
  h.patchMoves.add(48);
  h.runs.set(sha("a", 48), [run("test", "success")]);
  const id = await reviewed(a, 48);
  h.pulls.get(48)!.mergeable_state = "behind";
  await settle(a);
  await finishWriter(a);
  time.ms += CHECKS_START_WAIT_MS;
  await settle(a);
  expect(await writerWake(a)).toBeNull();
  const [r] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${a} and change_id = ${id} order by task_id desc`;
  await calls.review_verdict!(two.service, a, { projectRef: at[a]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: r!.task_id } }, { findings: [], summary: "Checked the diff and relevant regression tests. No issues." });
  await settle(a);
  expectRestart(await writerWake(a));
  expect(h.tried).toBe(0);
  h.runs.set(sha("b", 48), [run("test", "success")]);
  await settle(a);
  expect(h.merges).toEqual([`#48 at ${sha("b", 48)}`]);
});

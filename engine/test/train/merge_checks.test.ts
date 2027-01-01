import { expect } from "bun:test";
import type { CheckRun } from "fleetd/hub/train/checks";
import { githubArea } from "../../src/github/area.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { bound, deliverWebhook, standIn } from "../github/standin.ts";
import { instance } from "../harness.ts";
import { at, calls, clock, one, setup, BATCH_SKIP_WORKFLOW, batchPr, change, db, hubOf, jobRun, linux, messages, moves, ownTest, pr, readyTogether, reviewed, run, settle, sha, squashes, timed } from "./merge_kit.ts";

setup();

const told = async (teamId: string, text: string) => (await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${teamId}`).filter((t) => t.text.includes(text));

ownTest("a check that failed on a PR's own head runs again once: passing, the PR merges and its author and the lead hear it was flaky; failing again, it goes back", async ({ a }) => {
  const h = hubOf(a);
  pr(a, 36);
  h.runs.set(sha("a", 36), [jobRun(10, "unit", "failure", 500, 600)]);
  h.logs.set(600, "2031-05-06T07:08:09.0000000Z \u001b[31m(fail) parser > reads a header [12.00ms]\u001b[0m\n");
  const id = await reviewed(a, 36);
  await db.admin`delete from lead_triggers where team_id = ${a}`;
  await settle(a);
  // Re-run, not red: still in CI.
  expect(h.reruns).toContain("job 600");
  expect((await change(a, id)).state).toBe("ci");
  // GitHub lists the latest run of each check.
  h.runs.set(sha("a", 36), [jobRun(11, "unit", "success", 500, 601)]);
  const before = messages.length;
  await settle(a);
  expect((await change(a, id)).state).toBe("merged");
  const text = `flaky CI on ${sha("a", 36).slice(0, 12)}: unit (test parser > reads a header) failed, then passed when the train re-ran it, so the train carries on; nothing to do`;
  expect(await told(a, text)).toHaveLength(1);
  expect(messages.slice(before).filter((m) => m.text === `Your PR https://github.com/acme/web/pull/36 (${id}): ${text}.`)).toHaveLength(1);
  // Red on its re-run too: it goes back to its author.
  pr(a, 37);
  h.runs.set(sha("a", 37), [jobRun(20, "unit", "failure", 510, 610)]);
  const red = await reviewed(a, 37);
  await settle(a);
  expect(h.reruns.filter((r) => r === "job 610")).toHaveLength(1);
  h.runs.set(sha("a", 37), [jobRun(21, "unit", "failure", 510, 611)]);
  await settle(a);
  expect(await change(a, red)).toMatchObject({ state: "ci_failed", lastError: "unit" });
  expect(h.reruns.filter((r) => r.startsWith("job 61"))).toHaveLength(1);
});

for (const [retargeted, when] of [["member", "status"], ["batch", "checks"]] as const) {
  ownTest(`a green batch never lands after its ${retargeted} PR is retargeted off the default branch during ${when}`, async ({ a }) => {
    const hub = hubOf(a);
    squashes(a);
    const ids = await readyTogether(a, [44, 45]);
    await settle(a);
    const opened = batchPr(hub);
    const number = retargeted === "member" ? 45 : opened;
    const head = hub.pulls.get(opened)!.head.sha;
    const retarget = (sha: string) => {
      if (sha === head) hub.pulls.get(number)!.base.ref = "release";
    };
    if (when === "status") hub.onSuccess = retarget;
    else hub.onChecks = retarget;
    hub.runs.set(head, [run("check", "success")]);
    await settle(a);
    expect(hub.merges.some((merge) => merge.startsWith(`#${opened} `))).toBe(false);
    expect(hub.pulls.get(opened)!.state).toBe("closed");
    if (retargeted === "member") {
      expect(hub.pulls.get(45)!.state).toBe("open");
      expect((await change(a, ids[1]!)).lastError).toBe("held: its base is release; waiting for the PR to target main");
    }
  });
}

ownTest("a check the batch skips must pass on a member's own head first: one that hasn't reported it stays out, and alone waits for it", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  h.workflowFiles = [[".github/workflows/ci.yml", BATCH_SKIP_WORKFLOW]];
  // Past the 10 minutes the train keeps a repo's workflows: it reads them again.
  time.ms += 11 * 60_000;
  const ids = await readyTogether(a, [41, 42, 43]);
  h.runs.set(sha("a", 41), [jobRun(51, "unit", "success", 560, 661), jobRun(52, "e2e", "success", 560, 662)]);
  h.runs.set(sha("a", 42), [jobRun(53, "unit", "success", 561, 663)]);
  h.runs.set(sha("a", 43), [jobRun(54, "unit", "success", 562, 664), jobRun(55, "e2e", "success", 562, 665)]);
  await settle(a);
  expect(h.batch).toEqual([41, 43]);
  expect(await change(a, ids[1]!)).toMatchObject({ state: "ready", lastError: "not in this batch: its own head hasn't reported `e2e` yet" });
  // The batch's head skips e2e: no failure.
  const opened = batchPr(h);
  h.runs.set(h.pulls.get(opened)!.head.sha, [jobRun(56, "unit", "success", 563, 666), jobRun(57, "e2e", "skipped", 563, 667)]);
  await settle(a);
  expect((await change(a, ids[0]!)).state).toBe("merged");
  expect((await change(a, ids[2]!)).state).toBe("merged");
  // Alone, it waits for e2e on its own head, then merges.
  await settle(a);
  expect((await change(a, ids[1]!)).state).toBe("ci");
  h.runs.set(sha("a", 42), [jobRun(53, "unit", "success", 561, 663), jobRun(58, "e2e", "success", 561, 668)]);
  await settle(a);
  expect((await change(a, ids[1]!)).state).toBe("merged");
});

ownTest("a second batch whose squash GitHub merged without answering is finished by the next step, every PR recorded merged", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  const ahead = await readyTogether(a, [72, 73]);
  await settle(a);
  const lead = batchPr(h);
  const behind = await readyTogether(a, [74, 75]);
  await settle(a);
  const follower = batchPr(h);
  expect(follower).not.toBe(lead);
  time.ms += 5 * 60_000;
  h.unanswered.add(follower);
  h.runs.set(h.pulls.get(lead)!.head.sha, [run("check", "success")]);
  h.runs.set(h.pulls.get(follower)!.head.sha, [run("check", "success")]);
  await settle(a);
  await settle(a);
  // Landed once, and every PR of both stages is merged with its squash, none back in line.
  expect(h.merges.filter((m) => m.startsWith(`#${follower}`))).toHaveLength(1);
  for (const id of [...ahead, ...behind]) expect(await change(a, id)).toMatchObject({ state: "merged", mergedSha: sha("c", follower) });
  expect(h.merges.filter((m) => m.startsWith("#72") || m.startsWith("#74"))).toEqual([]);
});

ownTest("a batch whose Mac jobs wait for a free machine past 45 minutes stays in CI, and merges once they are green", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  const ids = await readyTogether(a, [72, 73]);
  await settle(a);
  const batch = batchPr(h);
  const head = h.pulls.get(batch)!.head.sha;
  const t0 = time.ms;
  const look = async (min: number, macs: CheckRun[]) => {
    time.ms = t0 + min * 60_000;
    h.runs.set(head, [...linux(t0), ...macs]);
    await settle(a);
    return await Promise.all(ids.map(async (id) => (await change(a, id)).state));
  };
  expect(await look(20, [timed(t0, "mac 1/3"), timed(t0, "mac 2/3"), timed(t0, "mac 3/3")])).toEqual(["ci", "ci"]);
  // Past 45 minutes: one Mac job green, two still queued.
  expect(await look(46, [timed(t0, "mac 1/3"), timed(t0, "mac 2/3"), timed(t0, "mac 3/3", 26, 39)])).toEqual(["ci", "ci"]);
  expect(await look(75, [timed(t0, "mac 1/3", 48, 62), timed(t0, "mac 2/3", 63), timed(t0, "mac 3/3", 26, 39)])).toEqual(["ci", "ci"]);
  expect(h.pulls.get(batch)!.state).toBe("open");
  expect(await look(78, [timed(t0, "mac 1/3", 48, 62), timed(t0, "mac 2/3", 63, 77), timed(t0, "mac 3/3", 26, 39)])).toEqual(["merged", "merged"]);
  expect(h.merges).toEqual([`#${batch} at ${head}`]);
});

for (const [what, mac, limit, why] of [
  ["a job that hangs", 50, 95, "mac 1/3 ran for 45 min without finishing"],
  ["a queue that stands still", undefined, 130, "mac 1/3 waited for a runner, and no check started or finished for 120 min"],
] as const) {
  ownTest(`${what} still ends the wait of a batch and of a PR alone, saying so`, async ({ a, b, time }) => {
    squashes(a);
    const ids = await readyTogether(a, [72, 73]);
    pr(b, 72);
    const alone = await reviewed(b, 72);
    await settle(a, b);
    const batch = batchPr(hubOf(a));
    const t0 = time.ms;
    const checks = [...linux(t0), timed(t0, "mac 1/3", mac)];
    hubOf(a).runs.set(hubOf(a).pulls.get(batch)!.head.sha, checks);
    hubOf(b).runs.set(sha("a", 72), checks);
    time.ms = t0 + (limit - 1) * 60_000;
    await settle(a, b);
    expect((await change(a, ids[0]!)).state).toBe("ci");
    expect((await change(b, alone)).state).toBe("ci");
    time.ms = t0 + limit * 60_000;
    await settle(a, b);
    expect(hubOf(a).pulls.get(batch)!.state).toBe("closed");
    expect((await moves(a, ids[0]!)).some((m) => m.includes(`batch #${batch}'s CI timed out: ${why}; each of its PRs goes alone`))).toBe(true);
    expect(await change(b, alone)).toMatchObject({ state: "ci_failed", lastError: `CI timed out on ${sha("a", 72).slice(0, 12)}: ${why}` });
  });
}

async function parked(team: string, required = ["unit", "lint"], other: CheckRun[] = []) {
  const h = hubOf(team);
  const head = sha("a", 37);
  pr(team, 37);
  h.required = required;
  h.runs.set(head, [...other, run("lint", "success"), jobRun(20, "unit", "failure", 510, 610)]);
  const id = await reviewed(team, 37);
  await settle(team);
  h.runs.set(head, [...other, run("lint", "success"), jobRun(21, "unit", "failure", 510, 611)]);
  await settle(team);
  expect(await change(team, id)).toMatchObject({ state: "ci_failed", lastError: "unit" });
  return { h, id, head };
}

ownTest("a green rerun on a parked head returns to ready and merges without a push even if the delivery was lost", async ({ a, time }) => {
  const { h, id, head } = await parked(a);
  const sent = messages.length;
  h.runs.set(head, [run("lint", "success"), jobRun(22, "unit", "success", 510, 612)]);
  time.ms += 30 * 60_000;
  await settle(a);
  expect(await moves(a, id)).toContain("ci_failed→ready");
  expect(await change(a, id)).toMatchObject({ state: "merged", headSha: head });
  expect(messages.slice(sent).every(m => m.text.includes("nothing to do"))).toBe(true);
});

ownTest("change_enqueue reads a parked head now and reports the result", async ({ a }) => {
  const { h, head } = await parked(a, ["lint"]);
  const caller = { projectRef: at[a]!.projectRef, by: "lead:m1/p1", agent: { kind: "lead" as const } };
  const again = () => calls.change_enqueue!(one.service, a, caller, { prUrl: "https://github.com/acme/web/pull/37" });
  expect(await again()).toMatchObject({ change: { state: "ci_failed" }, next: expect.stringContaining("unit") });
  h.suites = [{ status: "in_progress", conclusion: null, latest_check_runs_count: 1 }];
  h.runs.set(head, [run("lint", "success")]);
  expect(await again()).toMatchObject({ change: { state: "ci_failed" }, next: expect.stringContaining("waiting") });
  h.suites = undefined;
  h.runs.set(head, [run("lint", "success"), run("unit", null)]);
  expect(await again()).toMatchObject({ change: { state: "ci_failed" }, next: expect.stringContaining("running") });
  h.runs.set(head, [run("lint", "success"), jobRun(22, "unit", "success", 510, 612)]);
  expect(await again()).toMatchObject({ change: { state: "ready" }, next: expect.stringContaining("CI passed") });
});

ownTest("a check delivery only wakes its parked head and never substitutes for the current jobs, requirements or hold", async ({ a }) => {
  const { h, id, head } = await parked(a);
  const sent = messages.length;
  const app = standIn();
  const receiver = await instance(db, "receiver", { clock, areas: [githubArea({
    endpoints: { api: app.url, web: app.url }, sealing: { open, seal }, sleep: async () => {}, app: app.app,
  })] });
  try {
    await bound(db.admin, a, { id: 21, account: "acme" });
    let reads = 0;
    h.onChecks = sha => { if (sha === head) reads++; };
    const deliver = async (sha: string, event = "check_suite") => {
      const check_suite = { head_sha: sha, conclusion: "success" };
      const response = await deliverWebhook(receiver.httpPort, event, {
        installation: { id: 21 }, repository: { full_name: "Acme/Web" },
        ...(event === "status" ? { sha, state: "success" }
          : event === "pull_request" ? { action: "unlabeled", label: { name: "hold" }, pull_request: { number: 37, head: { sha } } }
          : { action: "completed", check_suite }),
      }, app.sign);
      expect(response.status).toBe(204);
      await settle(a);
    };
    await deliver(sha("b", 37));
    expect(reads).toBe(0);
    for (const lint of ["failure", null, undefined]) {
      h.runs.set(head, [jobRun(22, "unit", "success", 510, 612), ...(lint === undefined ? [] : [run("lint", lint)])]);
      await deliver(head);
      expect((await change(a, id)).state).toBe("ci_failed");
    }
    expect(reads).toBe(3);
    h.runs.set(head, [jobRun(22, "unit", "success", 510, 612), { ...run("lint", "success"), head_sha: sha("b", 37) }]);
    await deliver(head, "status");
    expect(reads).toBe(4);
    expect((await change(a, id)).state).toBe("ci_failed");
    h.runs.set(head, [jobRun(22, "unit", "success", 510, 612), run("lint", "success")]);
    h.pulls.get(37)!.labels = [{ name: "hold" }];
    await deliver(head);
    expect((await change(a, id)).state).toBe("ci_failed");
    expect(messages).toHaveLength(sent);
    h.pulls.get(37)!.labels = [];
    await deliver(head, "pull_request");
    expect(await moves(a, id)).toContain("ci_failed→ready");
    expect(await change(a, id)).toMatchObject({ state: "merged", headSha: head });
    expect(messages.slice(sent).every(m => m.text.includes("nothing to do"))).toBe(true);
  } finally {
    await receiver.stop();
    app.stop();
  }
});

ownTest("an older green unit workflow cannot stand in for the missing rerun", async ({ a, time }) => {
  const other = jobRun(10, "unit", "success", 500, 600);
  const { h, id, head } = await parked(a, ["lint"], [other]);
  await db.admin`update train_waits set state = 'waiting' where kind = 'ci' and change_id = ${id} and team_id = ${a}`;
  h.runs.set(head, [run("lint", "success"), other]);
  const empty = { status: "queued", conclusion: null, latest_check_runs_count: 0 };
  const green = { status: "completed", conclusion: "success", latest_check_runs_count: 1 };
  for (const conclusion of [null, "failure", "cancelled", "timed_out"]) {
    h.suites = [empty, green, { ...green, status: conclusion ? "completed" : "in_progress", conclusion }];
    time.ms += 30 * 60_000;
    await settle(a);
    expect((await change(a, id)).state).toBe("ci_failed");
  }
  expect(await moves(a, id)).not.toContain("ci_failed→ready");
  h.suites = [empty, green, green];
  h.runs.set(head, [run("lint", "success"), other, jobRun(22, "unit", "success", 520, 612)]);
  time.ms += 30 * 60_000;
  await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

ownTest("the entire failed matrix must pass even when the displayed job list was clipped", async ({ a, time }) => {
  const h = hubOf(a);
  const head = sha("a", 37);
  pr(a, 37);
  h.required = ["lint"];
  const jobs = (offset: number, verdict: string) => [run("lint", "success"), ...Array.from({ length: 48 }, (_, i) =>
    jobRun(10 + offset + i, `integration test (ubuntu-latest, node-22, ${i}/48)`, verdict, 510, 610 + offset + i))];
  h.runs.set(head, jobs(0, "failure"));
  const id = await reviewed(a, 37);
  await settle(a);
  h.runs.set(head, jobs(100, "failure"));
  await settle(a);
  expect((await change(a, id)).lastError?.endsWith("…")).toBe(true);
  await db.admin`update train_waits set state = 'waiting' where kind = 'ci' and change_id = ${id} and team_id = ${a}`;
  h.runs.set(head, jobs(200, "success"));
  time.ms += 30 * 60_000;
  await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

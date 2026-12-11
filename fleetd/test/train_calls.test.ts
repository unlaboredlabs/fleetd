// The train's and the reviews' lead calls through the hub's lead-call registry (train/calls.rs, serve/wire.rs
// `CheckCalls`): `change_enqueue`, `review_verdict` and `review_read`, and the train's project_get field.
import { afterEach, expect, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { leadCalls, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import { prKey } from "../src/hub/reviews/verdicts.ts";
import { registerLeadCalls } from "../src/hub/train/calls.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import { start as startTrain } from "../src/hub/train/loops.ts";
import { ToolError } from "../src/shared/errors.ts";
import { Kit, PROJECT } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});

/** A hub whose train runs over the kit's fake GitHub and host. */
function lab() {
  const k = new Kit();
  kits.push(k);
  const hub = new Hub({ home: k.dir, listen: { host: "127.0.0.1", port: 0 } }, k.db, k.clock);
  const reviews = withReviews(k.train, k.host);
  hub.area("merge_train", () => ({ train: k.train, reviews, host: new HubHost(hub) }));
  // The verdicts read tasks from the hub's table.
  const task = (id: string, kind: string, pr?: string) =>
    k.db.conn
      .query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, data) VALUES (?, ?, ?, 'W1', 'running', ?)")
      .run(Number(id.slice(1)), PROJECT.machineId, PROJECT.projectId, JSON.stringify({ taskId: id, projectRef: PROJECT, workstreamId: "W1", kind, state: "running", title: "t", ...(pr ? { pr } : {}) }));
  return { k, hub, reviews, task };
}

const lead: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/storefront", agent: { kind: "lead" } };

test("change_enqueue puts the PR on the train and says what the lead does next; a refusal is the call's error", async () => {
  const { k, hub } = lab();
  registerLeadCalls(hub);
  const url = k.pr(7, "fleetd/T7-a", { "a.md": "a\n" });
  const handler = leadCalls(hub).handler("change_enqueue")!;
  const out = (await handler(lead, { op: "change_enqueue", prUrl: url, taskId: "T7" })) as { change: { changeId: string; state: string }; next: string };
  expect(out.change).toMatchObject({ changeId: "X1", state: "reviewing" });
  expect(out.next).toBe("don't merge it yourself or post the fleetd/train status; the train merges it and the outcome arrives in a wake.");
  const refused = await Promise.resolve(handler(lead, { op: "change_enqueue", prUrl: "https://github.com/acme/storefront/pull/99", taskId: "T99" })).catch((e) => e);
  expect(refused).toBeInstanceOf(ToolError);
  expect((refused as ToolError).code).toBe("not_found");
  const bad = await Promise.resolve(handler(lead, { op: "change_enqueue", prUrl: "nope" })).catch((e) => e);
  expect((bad as ToolError).code).toBe("invalid");
});

test("review_verdict takes a findings list, derives its counts, and review_read gives each finding back, secrets hidden", async () => {
  const { k, hub, task } = lab();
  registerLeadCalls(hub);
  const url = k.pr(9, "fleetd/T9-a", { "a.md": "a\n" });
  task("T70", "review", url);
  const reviewer: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/storefront", agent: { kind: "task", taskId: "T70" } };
  const findings = [
    { severity: "nonBlocking", path: "a.md", line: 3, claim: "A typo." },
    { severity: "blocking", path: "a.md", line: 1, claim: "Prints GH_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789", repro: { command: "cat a.md", output: "GH_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789" } },
  ];
  const recorded = (await leadCalls(hub).handler("review_verdict")!(reviewer, { op: "review_verdict", prHeadSha: "e".repeat(40), summary: "Ran nothing: the change is docs only, with no findings.", findings })) as {
    verdict: { blocking: number; nonBlocking: number };
  };
  expect(recorded.verdict).toMatchObject({ blocking: 1, nonBlocking: 1 });
  const read = (await leadCalls(hub).handler("review_read")!(reviewer, { op: "review_read" })) as {
    prs: { reviews: { blocking: number; items?: { severity: string; claim: string; repro?: { output: string } }[] }[] }[];
  };
  const review = read.prs[0]!.reviews[0]!;
  expect(review.blocking).toBe(1);
  expect(review.items?.map((f) => f.severity)).toEqual(["blocking", "nonBlocking"]);
  expect(review.items?.[0]?.claim).toBe("Prints GH_TOKEN=[secret]");
  expect(review.items?.[0]?.repro?.output).toBe("GH_TOKEN=[secret]");
});

test("review_verdict refuses a placeholder first report, saying what to send, and records the real verdict that follows", async () => {
  const { k, hub, task } = lab();
  registerLeadCalls(hub);
  const url = k.pr(12, "fleetd/T12-a", { "a.md": "a\n" });
  task("T73", "review", url);
  const reviewer: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/storefront", agent: { kind: "task", taskId: "T73" } };
  const verdict = leadCalls(hub).handler("review_verdict")!;
  const send = (call: Record<string, unknown>) => Promise.resolve(verdict(reviewer, { op: "review_verdict", prHeadSha: "f".repeat(40), ...call } as never)).catch((e) => e as ToolError);
  const recorded = () => k.db.conn.query("SELECT COUNT(*) AS n FROM review_verdicts WHERE task_id = 'T73'").get() as { n: number };
  // What Gemini reviewers sent first: each would have recorded as a clean pass.
  for (const [call, said] of [
    [{ summary: "PLACEHOLDER", findings: [] }, 'summary: "PLACEHOLDER" reads as a stand-in for the verdict: "PLACEHOLDER" in a single word'],
    [{ summary: "Placeholder verdict, the real one follows.", findings: [] }, 'reads as a stand-in for the verdict: "Placeholder" in only 6 words'],
    [{ summary: "   ", findings: [] }, 'summary: empty'],
    [{ summary: "Looks good.", findings: [] }, 'summary: 11 characters ("Looks good."), under the 40 a verdict needs'],
    [{ summary: "Checked the whole diff of a.md and ran its tests.", findings: [{ severity: "blocking", claim: "PLACEHOLDER" }] }, 'findings[0].claim: "PLACEHOLDER" is only a stand-in'],
  ] as const) {
    const refused = await send(call);
    expect(refused).toBeInstanceOf(ToolError);
    expect((refused as ToolError).code).toBe("invalid");
    expect((refused as ToolError).message).toContain(said);
    expect((refused as ToolError).fix).toBe(
      "Call report once, when the review is done: summary in 40 to 4000 characters saying what you checked and what you found, and findings listing every finding with its severity and claim ([] when there are none). Nothing is recorded until then.",
    );
  }
  const long = await send({ summary: "x".repeat(4001), findings: [] });
  expect((long as ToolError).message).toBe("summary: 4001 characters, over the 4000 a verdict takes");
  expect(recorded().n).toBe(0);
  // The real verdict then records, and a summary that names a placeholder in the code under review is a real one.
  const real = (await send({
    summary: "Read a.md whole: its install step still says PLACEHOLDER where the command goes, which blocks.",
    findings: [{ severity: "blocking", path: "a.md", line: 1, claim: "The install step reads PLACEHOLDER instead of the command a person runs." }],
  })) as { verdict: { blocking: number } };
  expect(real.verdict.blocking).toBe(1);
  expect(recorded().n).toBe(1);
});

test("review_read: an author reads any PR of its bot it names, one it is stacked on, and no other bot's", async () => {
  const { k, hub, task } = lab();
  registerLeadCalls(hub);
  const mine = k.pr(10, "fleetd/T70-a", { "a.md": "a\n" });
  const sibling = k.pr(11, "fleetd/T71-a", { "b.md": "b\n" });
  const theirs = "https://github.com/acme/other/pull/12";
  task("T70", "write", mine);
  task("T71", "write", sibling);
  task("T72", "review", sibling);
  const reviewer: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/storefront", agent: { kind: "task", taskId: "T72" } };
  await leadCalls(hub).handler("review_verdict")!(reviewer, { op: "review_verdict", prHeadSha: "d".repeat(40), blocking: 1, nonBlocking: 0, summary: "b.md:1 blocks the stack: its link points at nothing" });
  k.db.conn
    .query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES ('T90', ?, ?, 1, 0, ?)")
    .run(prKey(theirs), "e".repeat(40), JSON.stringify({ taskId: "T90", blocking: 1, nonBlocking: 0, summary: "p2's own: secret/plan.rs:1" }));
  const author: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/storefront", agent: { kind: "task", taskId: "T70" } };
  const read = leadCalls(hub).handler("review_read")!;
  for (const pr of [sibling, "#11"]) {
    const out = (await read(author, { op: "review_read", pr })) as { prs: { pr: string; reviews: { taskId: string; findings: string }[] }[] };
    expect(out.prs.map((p) => p.pr)).toEqual([sibling]);
    expect(out.prs[0]!.reviews.map((r) => [r.taskId, r.findings])).toEqual([["T72", "b.md:1 blocks the stack: its link points at nothing"]]);
  }
  // Leaving out pr still lists only its own.
  const own = (await read(author, { op: "review_read" })) as { prs: { pr: string }[] };
  expect(own.prs.map((p) => p.pr)).toEqual([mine]);
  const refused = await Promise.resolve().then(() => read(author, { op: "review_read", pr: theirs })).catch((e) => e);
  expect((refused as ToolError).code).toBe("forbidden");
  expect((refused as ToolError).message).toBe(`PR ${theirs} is not one of this bot's PRs; another bot's reviews are not yours to read.`);
  // A reviewer still reads only the PR it reviews.
  const notReviewed = await Promise.resolve().then(() => read(reviewer, { op: "review_read", pr: mine })).catch((e) => e);
  expect((notReviewed as ToolError).message).toContain("is not one of T72's PRs");
});

test("review_verdict without prHeadSha records the head each reviewer or checker actually reviewed when two heads share a patch id", async () => {
  const { k, hub, reviews, task } = lab();
  startTrain(hub);
  const url = k.pr(14, "fleetd/T14-a", { "a.md": "a\n" });
  const c1 = await k.enqueue(14);
  const head1 = c1.headSha;
  task("T50", "review", url);
  // First reviewer reports blocking on head1 (omitting prHeadSha).
  const reviewer1: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/storefront", agent: { kind: "task", taskId: "T50" } };
  const v1 = (await leadCalls(hub).handler("review_verdict")!(reviewer1, {
    op: "review_verdict",
    summary: "a.md:1 leaks the key into the published docs page",
    findings: [{ severity: "blocking", path: "a.md", line: 1, claim: "a.md:1 leaks the key", repro: { command: "bun test", output: "fail" } }],
  })) as { verdict: { prHeadSha?: string } };
  expect(v1.verdict.prHeadSha).toBe(head1);
  await reviews.handle({ seq: 0, eventType: "review.verdict", data: { taskId: "T50", prHeadSha: head1, blocking: 1, nonBlocking: 0 } });

  // Main moves and merges into PR #14: new head2 with the SAME patch id.
  k.commitMain({ "fix-on-main.md": "fixed\n" });
  expect(await k.train.github.updateBranch("acme/storefront", 14, false)).toBe("rebased");
  const head2 = (await k.train.github.pull("acme/storefront", 14)).head.sha.toLowerCase();
  expect(head2).not.toBe(head1);
  expect(await k.train.github.patchId("acme/storefront", "main", head2)).toBe(c1.patchId!);

  // A fresh review on head2 (and any proof checker spawned for it) MUST record head2, not head1!
  await k.train.step("acme/storefront");
  expect(k.host.spawns.length).toBe(2);
  const secondTaskId = "T51";
  task(secondTaskId, "review", url);
  const reviewer2: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/storefront", agent: { kind: "task", taskId: secondTaskId } };
  // Before reporting, reviewer2 calling review_read must still see the prior round's blocking findings from head1
  // even though head1 and head2 share the same patch id (while active siblings on head2 stay blinded).
  const readByR2 = (await leadCalls(hub).handler("review_read")!(reviewer2, { op: "review_read" })) as {
    prs: { pr: string; reviews: { taskId: string; prHeadSha?: string; items?: { severity: string; claim: string }[] }[] }[];
  };
  expect(readByR2.prs[0]!.reviews).toHaveLength(1);
  expect(readByR2.prs[0]!.reviews[0]).toMatchObject({ taskId: "T50", prHeadSha: head1 });
  expect(readByR2.prs[0]!.reviews[0]!.items?.map((i) => i.claim)).toEqual(["a.md:1 leaks the key"]);
  // Reviewer on head2 raises a single-company finding without repro, spawning a proof task (breaker/check) on head2.
  const v2 = (await leadCalls(hub).handler("review_verdict")!(reviewer2, {
    op: "review_verdict",
    summary: "potential leak of the key at a.md:1, not yet confirmed",
    findings: [{ severity: "blocking", path: "a.md", line: 1, claim: "potential leak" }],
    resolved: [{ id: "M1", status: "fixed", why: "fixed on main" }],
  })) as { verdict: { prHeadSha?: string } };
  expect(v2.verdict.prHeadSha).toBe(head2);
  await reviews.handle({ seq: 1, eventType: "review.verdict", data: { taskId: secondTaskId, prHeadSha: head2, blocking: 1, nonBlocking: 0 } });
  expect(k.host.spawns.length).toBe(3);
  const checkerTaskId = "T52";
  task(checkerTaskId, "review", url);
  const checker: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/storefront", agent: { kind: "task", taskId: checkerTaskId } };
  // An active sibling/checker on the same round still cannot read reviewer2's active verdict on head2, only prior round's head1.
  const readByChecker = (await leadCalls(hub).handler("review_read")!(checker, { op: "review_read" })) as {
    prs: { pr: string; reviews: { taskId: string; prHeadSha?: string }[] }[];
  };
  expect(readByChecker.prs[0]!.reviews.map((r) => [r.taskId, r.prHeadSha])).toEqual([["T50", head1]]);
  const vCheck = (await leadCalls(hub).handler("review_verdict")!(checker, {
    op: "review_verdict",
    summary: "refuted on head2: the key is redacted before it is written",
    checks: [{ id: "F1", verdict: "refuted", blocking: false, evidence: "fixed on main" }],
  })) as { verdict: { prHeadSha?: string } };
  expect(vCheck.verdict.prHeadSha).toBe(head2);
  const storedSha = k.db.conn
    .query<{ sha: string }, [string]>("SELECT sha FROM review_verdicts WHERE task_id = ?1 ORDER BY n DESC LIMIT 1")
    .get(checkerTaskId)?.sha;
  expect(storedSha).toBe(head2);

  // Conversely, if a reviewer started on head1 reports AFTER head2 was seen with the same patch id, it still records head1!
  const v1Late = (await leadCalls(hub).handler("review_verdict")!(reviewer1, {
    op: "review_verdict",
    summary: "late update on head1, sent after head2 was reviewed",
    findings: [],
  })) as { verdict: { prHeadSha?: string } };
  expect(v1Late.verdict.prHeadSha).toBe(head1);
});

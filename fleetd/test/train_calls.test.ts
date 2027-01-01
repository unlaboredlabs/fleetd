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
import { store } from "../src/hub/store/hub_store.ts";
import { link } from "../src/hub/link/index.ts";
import { CAP_EXACT_REVIEW } from "../src/shared/node_link.ts";
import { ToolError } from "../src/shared/errors.ts";
import { callOf } from "../src/cli/agent_mcp/index.ts";
import { decodeLeadCall } from "../src/hub/api/decode.ts";
import { prUrl } from "../src/shared/git_host.ts";
import { HostKit, type Other } from "./host_kit.ts";
import { Kit, PROJECT } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});

/** A hub whose train runs over the kit's fake GitHub and host. */
function lab<K extends Kit = Kit>(k = new Kit() as K) {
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

test("review_verdict binds the current session, model and effort even when two heads share a patch id", async () => {
  const { k, hub, reviews, task } = lab();
  startTrain(hub);
  const url = k.pr(14, "fleetd/T14-a", { "a.md": "a\n" });
  const c1 = await k.enqueue(14);
  const head1 = c1.headSha;
  const bind = (id: string, effort = "high") => {
    const ref = { machineId: PROJECT.machineId, threadId: `thread-${id}` };
    hub.db.conn.query("UPDATE tasks SET data = json_set(data, '$.threadRef', json(?)) WHERE n = ?").run(JSON.stringify(ref), Number(id.slice(1)));
    const at = new Date(k.clock.ms).toISOString();
    store(hub).threadUpsert({ thread: { ...PROJECT, ...ref, status: "running", model: k.host.picked[0]!.model, effort,
      asOf: at, lastProgressAt: at, stale: false, title: "Review", headline: "", latestMessageTail: "" } });
    return { via: ref.machineId, threadId: ref.threadId };
  };
  task("T50", "review", url);
  // First reviewer reports blocking on head1 (omitting prHeadSha).
  const reviewer1: LeadCaller = { ...bind("T50", "low"), projectRef: PROJECT, by: "lead:devbox/storefront", agent: { kind: "task", taskId: "T50" } };
  const clean = { op: "review_verdict", summary: "Checked this head and found no further problems.", findings: [] } as const;
  const send = leadCalls(hub).handler("review_verdict")!;
  await expect(send(reviewer1, clean)).rejects.toThrow("updated node");
  link(hub).can = (_machine, cap) => cap === CAP_EXACT_REVIEW;
  await expect(send({ ...reviewer1, threadId: "previous-attempt" }, clean)).rejects.toThrow("current review session");
  await expect(send(reviewer1, clean)).rejects.toThrow("model and effort");
  bind("T50");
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

  // A fresh review must record head2, not head1.
  await k.train.step("acme/storefront");
  expect(k.host.spawns.length).toBe(2);
  const secondTaskId = "T51";
  task(secondTaskId, "review", url);
  const reviewer2: LeadCaller = { ...bind(secondTaskId), projectRef: PROJECT, by: "lead:devbox/storefront", agent: { kind: "task", taskId: secondTaskId } };
  // Before reporting, reviewer2 calling review_read must still see the prior round's blocking findings from head1
  // even though head1 and head2 share the same patch id (while active siblings on head2 stay blinded).
  const readByR2 = (await leadCalls(hub).handler("review_read")!(reviewer2, { op: "review_read" })) as {
    prs: { reviews: unknown[]; open: { id: string; claim: string }[] }[];
  };
  expect(readByR2.prs[0]!.reviews).toEqual([]);
  expect(readByR2.prs[0]!.open).toMatchObject([{ id: "M1", claim: "a.md:1 leaks the key" }]);
  const v2 = (await leadCalls(hub).handler("review_verdict")!(reviewer2, {
    op: "review_verdict",
    summary: "potential leak of the key at a.md:1, not yet confirmed",
    findings: [{ severity: "blocking", path: "a.md", line: 1, claim: "potential leak" }],
    resolved: [{ id: "M1", status: "fixed", why: "fixed on main" }],
  })) as { verdict: { prHeadSha?: string } };
  expect(v2.verdict.prHeadSha).toBe(head2);
  await reviews.handle({ seq: 1, eventType: "review.verdict", data: { taskId: secondTaskId, prHeadSha: head2, blocking: 1, nonBlocking: 0 } });
  expect(k.host.spawns).toHaveLength(2); // no extra checker
  await expect(leadCalls(hub).handler("review_verdict")!(reviewer1, {
    op: "review_verdict", summary: "late update on head1, sent after head2 was reviewed", findings: [],
  })).rejects.toThrow("Only the current reviewer");
});

for (const [host, page] of [
  ["gitcafe", "git.cafe/acme/storefront"],
  ["origin", "cursor.com/codebase/acme/storefront"],
  ["origin", "cursor.com/origin/acme/storefront"],
] as [Other, string][]) {
  test(`a lead enqueues and reads a pull request by its address at ${page}, kept as one address`, async () => {
    const { k, hub, task } = lab(new HostKit(host));
    registerLeadCalls(hub);
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    k.pr(2, "fleetd/T2-b", { "b.md": "b\n" });
    const at = (n: number) => `https://${page}/pull/${n}`;
    const lead: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/storefront", agent: { kind: "lead" } };
    // As the lead's own tool sends it, through the contract, to the train.
    const call = (tool: string, input: Record<string, unknown>) => {
      const sent = decodeLeadCall(callOf("lead", tool, input)) as { op: string };
      return leadCalls(hub).handler(sent.op)!(lead, sent as never);
    };
    await call("change_enqueue", { prUrl: at(1), taskId: "T1" });
    const { change } = (await call("change_enqueue", { prUrl: at(2), taskId: "T2", after: [at(1)] })) as { change: { changeId: string } };
    const stored = [prUrl(k.repo, 1), prUrl(k.repo, 2)];
    expect(k.train.records.get(change.changeId)).toMatchObject({ prUrl: stored[1], after: [stored[0]] });

    // A Change whose reviewer was given the page's address, and one read by either.
    k.pr(3, "fleetd/T3-c", { "c.md": "c\n" });
    const third = prUrl(k.repo, 3);
    k.train.records.create({ changeId: "C9", projectRef: PROJECT, workstreamId: "W1", repo: k.repo, prNumber: 3, prUrl: third, branch: "fleetd/T3-c", headSha: k.head(3), state: "reviewing", reviews: [], createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z" });
    task("T70", "review", at(3));
    const reviewer: LeadCaller = { ...lead, agent: { kind: "task", taskId: "T70" } };
    await leadCalls(hub).handler("review_verdict")!(reviewer, { op: "review_verdict", prHeadSha: k.head(3), summary: "Read c.md whole: its one line is wrong, which blocks.", findings: [{ severity: "blocking", path: "c.md", line: 1, claim: "Says c, not d." }] });
    for (const pr of [at(3), third]) {
      expect(await call("review_read", { pr })).toMatchObject({ prs: [{ pr: third, reviews: [{ taskId: "T70", blocking: 1 }] }] });
    }
  });
}

for (const [retry, state] of [["green", "merged"], ["red", "ci_failed"], ["running", "ci_failed"], ["held", "ready"]] as const) {
  test(`change_enqueue sends a failed head through normal CI again when ${retry}`, async () => {
    const { k, hub } = lab(new Kit({ ciTimeoutMs: 5000 }));
    k.train.gate = k.gate;
    k.db.conn.query("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (1, ?, ?, 'open', ?)")
      .run(PROJECT.machineId, PROJECT.projectId, JSON.stringify(k.host.workstream("W1")));
    registerLeadCalls(hub);
    const prUrl = k.pr(7, "fleetd/retry", { "a.md": "a\n" });
    k.gh.required = ["test"];
    k.gh.runs = () => [{ id: 1, name: "test", status: "completed", conclusion: "failure" }];
    await k.enqueue(7);
    await k.settle();
    const { headSha, reviews } = k.change(7);
    expect(k.change(7).state).toBe("ci_failed");
    if (retry === "held") k.gh.pulls.get(7)!.labels = ["hold"];
    if (retry !== "red") k.gh.runs = () => retry === "running"
      ? [{ id: 2, name: "test", status: "in_progress" }]
      : [{ id: 2, name: "test", status: "completed", conclusion: "success" }];
    const lead: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/storefront", agent: { kind: "lead" } };
    const answer = await leadCalls(hub).handler("change_enqueue")!(lead, { op: "change_enqueue", prUrl });
    expect(answer).toMatchObject({ change: { state: "ready", headSha, reviews }, next: expect.stringContaining("read the checks again") });
    await k.settle();
    expect(k.change(7)).toMatchObject({ headSha, state });
    if (retry === "running") expect(k.change(7).lastError).toContain("CI timed out");
  }, 30_000);
}

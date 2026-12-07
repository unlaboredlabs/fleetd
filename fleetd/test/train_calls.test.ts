// The train's and the reviews' lead calls through the hub's lead-call registry (train/calls.rs, serve/wire.rs
// `CheckCalls`): `change_enqueue`, `review_verdict` and `review_read`, and the train's project_get field.
import { afterEach, expect, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { leadCalls, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import { prKey } from "../src/hub/reviews/verdicts.ts";
import { registerLeadCalls } from "../src/hub/train/calls.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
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
  const recorded = (await leadCalls(hub).handler("review_verdict")!(reviewer, { op: "review_verdict", prHeadSha: "e".repeat(40), summary: "Ran nothing.", findings })) as {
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
  await leadCalls(hub).handler("review_verdict")!(reviewer, { op: "review_verdict", prHeadSha: "d".repeat(40), blocking: 1, nonBlocking: 0, summary: "b.md:1 blocks the stack" });
  k.db.conn
    .query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES ('T90', ?, ?, 1, 0, ?)")
    .run(prKey(theirs), "e".repeat(40), JSON.stringify({ taskId: "T90", blocking: 1, nonBlocking: 0, summary: "p2's own: secret/plan.rs:1" }));
  const author: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/storefront", agent: { kind: "task", taskId: "T70" } };
  const read = leadCalls(hub).handler("review_read")!;
  for (const pr of [sibling, "#11"]) {
    const out = (await read(author, { op: "review_read", pr })) as { prs: { pr: string; reviews: { taskId: string; findings: string }[] }[] };
    expect(out.prs.map((p) => p.pr)).toEqual([sibling]);
    expect(out.prs[0]!.reviews.map((r) => [r.taskId, r.findings])).toEqual([["T72", "b.md:1 blocks the stack"]]);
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

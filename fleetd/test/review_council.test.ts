import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { buildCouncil, toStoredFinding } from "../src/hub/reviews/council_view.ts";
import { setNeedsYou, setSnapshot } from "../src/hub/reviews/council_store.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import type { ReviewFinding } from "../src/hub/reviews/verdict_input.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { leadCalls, type LeadCall } from "../src/hub/lead_calls/index.ts";
import { checkCall } from "../src/hub/lead_calls/policy.ts";
import { registerLeadCalls } from "../src/hub/train/calls.ts";
import { ChangeRecords } from "../src/hub/train/records.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import { PrsGitHub } from "../src/hub/prs/github.ts";
import type { Change } from "../src/shared/contracts.ts";
import { caller, PROJECT } from "./hub-helpers.ts";
import { Kit, REPO } from "./train_kit.ts";
import { workstream } from "./work-kit.ts";

setDefaultTimeout(30_000);

const REPRO = { command: "bun test tax.test.ts", output: "Expected 10, got 20", test: "test('refund', () => expect(tax(-10)).toBe(-1));" };

const f = (path: string, line: number, claim: string, extra: Partial<ReviewFinding> = {}): ReviewFinding => ({
  severity: "blocking",
  path,
  line,
  claim,
  ...extra,
});

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});

// The rule: a lead call that comes from no session carries no person's identity, so it answers no review for one.
test("a lead call from no session answers no review, whatever the choice", () => {
  for (const choice of ["merge", "round"] as const) {
    const call = { op: "review_choose", repo: REPO, number: 7, choice } as LeadCall;
    expect(() => checkCall({ kind: "person" }, call), choice).toThrow("no workspace identity to answer a review");
    // A lead still asks: what it may choose is the handler's to say.
    expect(() => checkCall({ kind: "lead" }, call), choice).not.toThrow();
  }
});

test("review_choose MCP tool & lead call + PrRow.council on pr_list/pr_get", async () => {
  const k = new Kit();
  kits.push(k);
  const hub = new Hub({ home: k.dir, listen: { host: "127.0.0.1", port: 0 } }, k.db, k.clock);
  const reviews = withReviews(k.train, k.host);
  hub.area("merge_train", () => ({ train: k.train, reviews, host: new HubHost(hub) }));
  const tools = new Registry();
  registerAll(tools);
  registerLeadCalls(hub);
  const SHA = "c".repeat(40);
  const AT = "2026-10-22T10:00:00.000Z";
  hub.db.conn
    .query("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES (?1, ?2, ?2, ?3, ?4)")
    .run(PROJECT.machineId, PROJECT.projectId, AT, JSON.stringify({ ...PROJECT, title: PROJECT.projectId, workspaceRoot: "/w" }));
  const gh = {
    openPulls: async () => [
      {
        number: 7,
        title: "Tax fix",
        url: `https://github.com/${REPO}/pull/7`,
        state: "open",
        draft: false,
        merged: false,
        labels: [],
        head: { ref: "fleetd/T4-tax", sha: SHA },
        base: { ref: "main" },
        author: { login: "alice" },
        createdAt: AT,
        updatedAt: AT,
      },
    ],
    pull: async () => ({
      number: 7,
      title: "Tax fix",
      body: "Body",
      url: `https://github.com/${REPO}/pull/7`,
      state: "open",
      draft: false,
      merged: false,
      labels: [],
      head: { ref: "fleetd/T4-tax", sha: SHA },
      base: { ref: "main" },
      author: { login: "alice" },
      createdAt: AT,
      updatedAt: AT,
      additions: 40,
      deletions: 10,
      changedFiles: 2,
    }),
    pullFiles: async () => [],
    pullChecks: async () => [],
    pullReviews: async () => [],
    pullComments: async () => [],
  };
  hub.area("prs", (h) => new PrsGitHub(gh as unknown as ConstructorParameters<typeof PrsGitHub>[0], h.clock));
  const records = new ChangeRecords(hub.db);
  records.ensureTrain(REPO, PROJECT, k.clock.ms);
  const change = records.create({
    changeId: "",
    repo: REPO,
    projectRef: PROJECT,
    workstreamId: workstream(hub, PROJECT, "Tax fix").workstreamId,
    taskId: "T4",
    prUrl: `https://github.com/${REPO}/pull/7`,
    prNumber: 7,
    branch: "fleetd/T4-tax",
    headSha: SHA,
    patchId: "p1",
    state: "reviewing",
    lastError: "held: needs you: Stopped after 3 rounds.",
    reviews: [],
    createdAt: AT,
    updatedAt: AT,
  } as unknown as Change);

  // Seed a needs-you council snapshot with its hold.
  const seeded = buildCouncil({
    round: 3,
    extraRounds: 0,
    lanes: [
      { company: "claude", model: "claude-opus-5-5", verdict: "blocked" },
      { company: "google", model: "gemini-4-neon", verdict: "blocked" },
    ],
    rounds: [
      {
        round: 3,
        patchId: "p1",
        headSha: SHA,
        diffSize: 50,
        atMs: k.clock.ms,
        findings: [
          toStoredFinding({
            id: "T1#1",
            taskId: "T1",
            n: 1,
            lane: "claude",
            finding: f("src/tax/apply.ts", 57, "Refund double-counts discount", { repro: REPRO }),
            members: [{ taskId: "T1", lane: "claude", company: "claude", model: "claude-opus-5-5" }],
            bucket: "must",
            counts: true,
            why: "repro",
          }),
        ],
      },
    ],
    settled: true,
    needsYou: { limit: "rounds", why: "1 must-fix finding is still open after 3 rounds.", patchId: "p1", headSha: SHA, atMs: k.clock.ms },
    followups: [],
    commentUrl: `https://github.com/${REPO}/pull/7#issuecomment-99`,
    repo: REPO,
    headSha: SHA,
  });
  const seed = () => {
    setSnapshot(hub.db.conn, change.changeId, seeded, k.clock.ms);
    setNeedsYou(hub.db.conn, change.changeId, { limit: "rounds", why: seeded.ask!.why, patchId: "", headSha: "", atMs: k.clock.ms }, k.clock.ms);
  };
  seed();

  // pr_list and pr_get both expose PrRow.council with proof.url, path/line, queue.heldFor: "review", and ask choices.
  const listed = (await tools.call(hub, caller("read", true), "pr_list", { projectRef: PROJECT })) as {
    output?: { prs: { council?: typeof seeded; queue?: { heldFor?: string } }[] };
    error?: unknown;
  };
  expect(listed.error).toBeUndefined();
  expect(listed.output!.prs[0]!.queue?.heldFor).toBe("review");
  expect(listed.output!.prs[0]!.council?.verdict).toBe("needs-you");
  expect(listed.output!.prs[0]!.council?.findings[0]).toMatchObject({
    bucket: "must",
    state: "open",
    path: "src/tax/apply.ts",
    line: 57,
    by: "Opus 5.5",
    proof: { kind: "test", url: `https://github.com/${REPO}/pull/7#issuecomment-99` },
  });
  const got = (await tools.call(hub, caller("read", true), "pr_get", { repo: REPO, number: 7 })) as {
    output?: { pr: { council?: typeof seeded; queue?: { heldFor?: string } } };
  };
  expect(got.output?.pr.council?.verdict).toBe("needs-you");
  expect(got.output?.pr.queue?.heldFor).toBe("review");

  // MCP tool review_choose: non-human key refused for "merge"!
  const agentMerge = await tools.call(hub, caller("operate", false), "review_choose", { repo: REPO, number: 7, choice: "merge" });
  expect("error" in agentMerge && agentMerge.error.kind === "tool" && agentMerge.error.error.code).toBe("forbidden");

  // Lead call review_choose: lead refused for "merge"!
  const leadHandler = leadCalls(hub).handler("review_choose")!;
  await expect(
    leadHandler({ projectRef: PROJECT, by: "lead:devbox/storefront", agent: { kind: "lead" } }, { op: "review_choose", repo: REPO, number: 7, choice: "merge" }),
  ).rejects.toThrow("Only a person may choose Merge as is.");
  // Whoever makes the lead call: it names no person, so it records no person's choice.
  await expect(
    leadHandler({ projectRef: PROJECT, by: "local", agent: { kind: "person" } }, { op: "review_choose", repo: REPO, number: 7, choice: "merge" }),
  ).rejects.toThrow("Only a person may choose Merge as is.");
  expect((await tools.call(hub, caller("read", true), "pr_get", { repo: REPO, number: 7 })) as typeof got).toMatchObject({ output: { pr: { council: { verdict: "needs-you" } } } });

  // The PR belongs to this project even when a different bot runs the shared repo's train.
  const owner = { machineId: "devbox", projectId: "queue-owner" };
  records.rebindTrain(REPO, owner);
  const round = { op: "review_choose", repo: REPO, number: 7, choice: "round" } as const;
  await expect(leadHandler({ projectRef: owner, by: "lead:devbox/queue-owner", agent: { kind: "lead" } }, round))
    .rejects.toMatchObject({ code: "forbidden" });
  const queueKey = { ...caller("operate", true), grants: [{ role: "operate" as const, machines: [owner.machineId] }] };
  const denied = await tools.call(hub, queueKey, "review_choose", { repo: REPO, number: 7, choice: "round" });
  expect(denied).toMatchObject({ error: { kind: "tool", error: { code: "forbidden" } } });
  const ownKey = { ...caller("operate", true), grants: [{ role: "operate" as const, machines: [PROJECT.machineId] }] };

  // Seeded needs-you PR (no review_rounds or review_tasks rows): choosing "round" reads as "reviewing", NEVER "approved"!
  const humanRound = (await tools.call(hub, ownKey, "review_choose", { repo: REPO, number: 7, choice: "round" })) as {
    output?: { choice: string; council: typeof seeded; next?: string };
    error?: unknown;
  };
  expect(humanRound.error).toBeUndefined();
  expect(humanRound.output?.choice).toBe("round");
  expect(humanRound.output?.council.verdict).toBe("reviewing");
  expect(humanRound.output?.council.line).toBe("Reviewing round 3 of 4.");
  expect(humanRound.output?.council.short).toBe("Reviewing");
  expect(humanRound.output?.council.rounds).toBe(4);
  const gotAfterRound = (await tools.call(hub, caller("read", true), "pr_get", { repo: REPO, number: 7 })) as {
    output?: { pr: { council?: typeof seeded } };
  };
  expect(gotAfterRound.output?.pr.council?.verdict).toBe("reviewing");
  // The train gate must NOT treat it as approved either.
  expect((await reviews.again(k.train.records.get(change.changeId)!)).kind).not.toBe("ready");

  // Legacy views without a complete review cannot be used to approve the current head.
  seed();
  const humanMerge = await tools.call(hub, caller("operate", true), "review_choose", { repo: REPO, number: 7, choice: "merge" });
  expect("error" in humanMerge).toBe(true);
});

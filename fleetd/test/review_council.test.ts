// The review council engine (panel_rules.ts, council_view.ts, council_store.ts, reviews/service.ts,
// reviews/choose.ts, reviews/read.ts, hub/prs): deterministic dedupe & vote, CI-owned & unchanged-code enforcement,
// round limit 3, repeat-must-fix-twice immediate stop, size budget, needs-you + review_choose (person-only merge,
// lead choice & person override), follow-ups to lead, notes kept from writer, review_read blinding, PrRow.council,
// riskOf steering, and prompt rules.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { buildCouncil, toStoredFinding } from "../src/hub/reviews/council_view.ts";
import { getCouncil, putCouncilSnapshot } from "../src/hub/reviews/council_store.ts";
import {
  attributionOf,
  checkBatchTitle,
  followupsOf,
  forWriter,
  isCiOwned,
  type LaneVerdict,
  MAX_ROUNDS,
  mergeCouncil,
  needsProof,
  notesOf,
  parseDiffRanges,
  planChecks,
  resolveCheckVerdicts,
  riskOf,
  sameFinding,
} from "../src/hub/reviews/panel_rules.ts";
import { reviewRead } from "../src/hub/reviews/read.ts";
import { chosenMembers } from "../src/hub/reviews/second.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import type { CheckVerdict, MustFixAnswer, ReviewFinding } from "../src/hub/reviews/verdict_input.ts";
import { record } from "../src/hub/reviews/verdicts.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { registerLeadCalls } from "../src/hub/train/calls.ts";
import { heldFor } from "../src/hub/train/notes.ts";
import { ChangeRecords } from "../src/hub/train/records.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import { PrsGitHub } from "../src/hub/prs/github.ts";
import { Prompts } from "../src/hub/prompts/store.ts";
import type { RunsOn } from "../src/shared/ai_models.ts";
import type { AiModel, Change } from "../src/shared/contracts.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { Kit, REPO } from "./train_kit.ts";

setDefaultTimeout(30_000);

const REPRO = { command: "bun test tax.test.ts", output: "Expected 10, got 20", test: "test('refund', () => expect(tax(-10)).toBe(-1));" };

const f = (path: string, line: number, claim: string, extra: Partial<ReviewFinding> = {}): ReviewFinding => ({
  severity: "blocking",
  path,
  line,
  claim,
  ...extra,
});

/** The person's picks in Settings › AI, one per offered model: reviews run only on these. */
const picksOf = (models: AiModel[]): RunsOn[] => models.map((m) => ({ model: m.id, fast: false, effort: "high" }));

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});

function lab(opts: { models?: AiModel[]; goal?: string } = {}) {
  const k = new Kit();
  kits.push(k);
  const host = k.host as unknown as Record<string, unknown>;
  if (opts.models) {
    host.offeredModels = () => opts.models;
    host.reviewModels = () => picksOf(opts.models!);
  }
  if (opts.goal) host.workstreamGoal = () => opts.goal;
  const toldPerson: string[] = [];
  host.tellPerson = (_r: unknown, text: string) => toldPerson.push(text);
  const reviews = withReviews(k.train, k.host);
  const report = async (
    taskId: string,
    sha: string,
    findings: ReviewFinding[],
    extra: { summary?: string; company?: string; model?: string; resolved?: MustFixAnswer[]; checks?: CheckVerdict[] } = {},
  ) => {
    const blocking =
      extra.checks !== undefined && findings.length === 0
        ? extra.checks.filter((c) => c.verdict === "upheld" && c.blocking !== false && c.outOfScope !== true && c.duplicateOf === undefined).length
        : findings.filter((x) => x.severity === "blocking").length;
    const nonBlocking =
      extra.checks !== undefined && findings.length === 0
        ? extra.checks.filter((c) => c.verdict === "upheld" && (c.blocking === false || c.outOfScope === true) && c.duplicateOf === undefined).length
        : findings.length - blocking;
    const summary = extra.summary ?? (blocking > 0 ? "found issues" : "looks good");
    const company = extra.company ?? k.host.tasks.get(taskId)?.company;
    const model = extra.model ?? k.host.tasks.get(taskId)?.model;
    k.db.conn
      .query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, NULL, ?, ?, 0, ?)")
      .run(
        taskId,
        sha,
        blocking,
        JSON.stringify({
          taskId,
          prHeadSha: sha,
          blocking,
          nonBlocking,
          summary,
          ...(findings.length > 0 || extra.checks === undefined ? { findings } : {}),
          ...(extra.resolved ? { resolved: extra.resolved } : {}),
          ...(extra.checks ? { checks: extra.checks } : {}),
          ...(company ? { company } : {}),
          ...(model ? { model } : {}),
        }),
      );
    await reviews.handle({
      seq: 0,
      eventType: "review.verdict",
      data: {
        taskId,
        prHeadSha: sha,
        blocking,
        nonBlocking,
        ...(company ? { company } : {}),
        ...(model ? { model } : {}),
      },
    });
  };
  return { k, reviews, report, toldPerson };
}

test("merge pass: dedupes within ±3 lines + same claim, votes by company, requires proof for 1 company, sends out-of-scope to follow-up, rest to notes", () => {
  const claude: LaneVerdict = {
    taskId: "T1",
    lane: "claude",
    company: "claude",
    model: "claude-opus-5-5",
    findings: [
      f("src/tax/apply.ts", 57, "Refund path double-counts discount on multi-currency invoices"),
      f("src/tax/apply.ts", 58, "Missing idempotency check when refund retries"),
      f("src/tax/apply.ts", 120, "Rounding error on zero-cent line items"),
      f("src/billing/old.ts", 14, "Legacy billing helper skips zero check", { outOfScope: true }),
      f("src/tax/apply.ts", 90, "Missing null guard on currency code"),
      { severity: "nonBlocking", path: "src/tax/apply.ts", line: 12, claim: "Rename helper for clarity" },
    ],
  };
  const google: LaneVerdict = {
    taskId: "T2",
    lane: "google",
    company: "google",
    model: "gemini-4-neon",
    findings: [
      // Within ±3 lines (59 vs 57) + same claim -> merges with T1#1 (2 companies = Must fix).
      f("src/tax/apply.ts", 59, "Refund path double-counts discount on multi-currency invoices"),
      // Same claim as T1#3, but >3 lines apart (125 vs 120) -> does NOT merge.
      f("src/tax/apply.ts", 125, "Rounding error on zero-cent line items"),
      // Outside the brief's goal, EVEN though both Claude and Google reported it -> Follow-up!
      f("src/billing/old.ts", 15, "Legacy billing helper skips zero check", { outOfScope: true }),
      // Single-company blocker with failing-test repro -> Must fix!
      f("src/tax/cache.ts", 22, "Stale cache entry returned after refund", { repro: REPRO }),
    ],
  };

  const merged = mergeCouncil(
    [claude, google],
    [
      // Cross-company check upholds T1#2 -> Must fix.
      { taskId: "T1", n: 2, kind: "check", company: "openai", model: "gpt-6.3-astra", outcome: "upheld" },
      // Cross-company check refutes T1#5 -> Follow-up.
      { taskId: "T1", n: 5, kind: "check", company: "google", model: "gemini-4-neon", outcome: "refuted", why: "currency is validated at entry" },
      // Same-company check cannot prove T1#3 -> Follow-up (unproven).
      { taskId: "T1", n: 3, kind: "check", company: "claude", model: "claude-sonnet-5-5", outcome: "upheld" },
    ],
    { connectedCompanies: 3 },
  );

  // T1#1 + T2#1 merged into one Must fix listing both models and companies.
  const twoCo = merged.find((m) => m.id === "T1#1")!;
  expect(twoCo.bucket).toBe("must");
  expect(twoCo.counts).toBe(true);
  expect(twoCo.why).toBe("two");
  expect(twoCo.companies).toEqual(["claude", "google"]);
  expect(attributionOf(twoCo)).toBe("Opus 5.5, Gemini 4 Neon");
  expect(merged.some((m) => m.id === "T2#1")).toBe(false);

  // T1#2 had a DIFFERENT claim at line 58 (within ±3 lines of 57): did NOT merge with T1#1, and upheld by OpenAI -> Must fix.
  const upheld = merged.find((m) => m.id === "T1#2")!;
  expect(upheld.bucket).toBe("must");
  expect(upheld.why).toBe("upheld");
  expect(attributionOf(upheld)).toBe("Opus 5.5, GPT-6.3 Astra");

  // T1#3 and T2#2 were >3 lines apart -> did NOT merge; T1#3 same-company check didn't count -> unproven Follow-up; T2#2 still needs proof.
  const far1 = merged.find((m) => m.id === "T1#3")!;
  expect(far1.bucket).toBe("followup");
  expect(far1.why).toBe("unproven");
  const far2 = merged.find((m) => m.id === "T2#2")!;
  expect(far2.why).toBe("checking");
  expect(needsProof(merged).map((m) => m.id)).toEqual(["T2#2"]);
  expect(needsProof(merged)[0]!.needsProof).toEqual({ kind: "check", excludeCompany: "google" });

  // Outside the brief's goal (even with 2 companies agreeing) -> Follow-up, never Must fix.
  const oos = merged.find((m) => m.id === "T1#4")!;
  expect(oos.bucket).toBe("followup");
  expect(oos.counts).toBe(false);
  expect(oos.why).toBe("out_of_scope");
  expect(attributionOf(oos)).toBe("Outside the brief");

  // Refuted single-company blocker -> Follow-up.
  const refuted = merged.find((m) => m.id === "T1#5")!;
  expect(refuted.bucket).toBe("followup");
  expect(refuted.why).toBe("unproven");

  // Single-company blocker with failing-test repro -> Must fix.
  const proved = merged.find((m) => m.id === "T2#4")!;
  expect(proved.bucket).toBe("must");
  expect(proved.why).toBe("repro");
  expect(attributionOf(proved)).toBe("Proven by a failing test");

  // Non-blocking -> Note; never sent to writer.
  const note = merged.find((m) => m.id === "T1#6")!;
  expect(note.bucket).toBe("note");
  expect(notesOf(merged).map((m) => m.id)).toEqual(["T1#6"]);
  expect(followupsOf(merged).map((m) => m.id)).toEqual(["T1#3", "T1#4", "T1#5"]);
  expect(forWriter(merged).map((w) => w.finding.path)).toEqual(["src/tax/apply.ts", "src/tax/apply.ts", "src/tax/cache.ts"]);

  // With only 1 company connected, single-company blocker demands a breaker failing test (not a check).
  const oneCo = mergeCouncil(
    [{ taskId: "T9", lane: "claude", company: "claude", model: "claude-opus-5-5", findings: [f("a.ts", 5, "Drops webhook payload on retry")] }],
    [],
    { connectedCompanies: 1 },
  );
  expect(needsProof(oneCo)[0]!.needsProof).toEqual({ kind: "breaker", excludeCompany: "claude" });
  expect(sameFinding(f("a.ts", 10, "Refund double-counts discount"), f("a.ts", 13, "Refund double-counts discount"))).toBe(true);
  expect(sameFinding(f("a.ts", 10, "Refund double-counts discount"), f("a.ts", 14, "Refund double-counts discount"))).toBe(false);
  // Near-identical paraphrases within ±3 lines merge AND preserve every member's own claim wording!
  const mergedNear = mergeCouncil(
    [
      {
        taskId: "T18",
        lane: "claude",
        company: "claude",
        model: "claude-opus-5-5",
        findings: [f("src/cart.ts", 10, "Null pointer dereference on empty cart")],
      },
      {
        taskId: "T19",
        lane: "google",
        company: "google",
        model: "gemini-4-neon",
        findings: [f("src/cart.ts", 12, "Null dereference when cart is empty")],
      },
    ],
    [],
    { connectedCompanies: 2 },
  );
  expect(mergedNear.length).toBe(1);
  expect(mergedNear[0]!.bucket).toBe("must");
  expect(mergedNear[0]!.why).toBe("two");
  expect(mergedNear[0]!.claims).toEqual(["Null pointer dereference on empty cart", "Null dereference when cart is empty"]);
  expect(forWriter(mergedNear)[0]!.finding.claim).toContain("Null pointer dereference on empty cart");
  expect(forWriter(mergedNear)[0]!.finding.claim).toContain("Null dereference when cart is empty");
  expect(toStoredFinding(mergedNear[0]!).claim).toContain("Null pointer dereference on empty cart");
  expect(toStoredFinding(mergedNear[0]!).claim).toContain("Null dereference when cart is empty");
  expect(sameFinding(mergedNear[0]!.finding, f("src/cart.ts", 11, "Null dereference when cart is empty"))).toBe(true);

  // Short distinct claims differing in a single key word (DELETE vs POST, discount vs tax, tenantId vs userId)
  // NEVER merge, NEVER drop the second bug, and NEVER promote to 'two'!
  const distinctAuth = mergeCouncil(
    [
      {
        taskId: "T22",
        lane: "claude",
        company: "claude",
        model: "claude-opus-5-5",
        findings: [f("src/bots.ts", 40, "Missing auth check on DELETE /bots")],
      },
      {
        taskId: "T23",
        lane: "google",
        company: "google",
        model: "gemini-4-neon",
        findings: [f("src/bots.ts", 42, "Missing auth check on POST /bots")],
      },
    ],
    [],
    { connectedCompanies: 2 },
  );
  expect(distinctAuth.length).toBe(2);
  expect(distinctAuth.every((m) => m.why === "checking" && m.companies.length === 1)).toBe(true);
  expect(
    sameFinding(
      f("src/tax.ts", 10, "Refund double-counts the discount"),
      f("src/tax.ts", 12, "Refund double-counts the tax"),
    ),
  ).toBe(false);
  expect(
    sameFinding(
      f("src/cache.ts", 10, "The cache key omits tenantId"),
      f("src/cache.ts", 12, "The cache key omits userId"),
    ),
  ).toBe(false);
  // Distinct bugs within ±3 lines sharing only a subject noun phrase NEVER merge and NEVER drop the second bug!
  const distinctToken = mergeCouncil(
    [
      {
        taskId: "T20",
        lane: "claude",
        company: "claude",
        model: "claude-opus-5-5",
        findings: [f("src/s.ts", 10, "The session token is written to the log on every request, leaking the secret")],
      },
      {
        taskId: "T21",
        lane: "google",
        company: "google",
        model: "gemini-4-neon",
        findings: [f("src/s.ts", 12, "The session token expiry is never checked, so an expired token still logs in")],
      },
    ],
    [],
    { connectedCompanies: 2 },
  );
  expect(distinctToken.length).toBe(2);
  expect(distinctToken.every((m) => m.why === "checking" && m.companies.length === 1)).toBe(true);
  expect(
    sameFinding(
      f("src/b.ts", 10, "Deleting a bot leaves its review_rounds rows behind"),
      f("src/b.ts", 12, "Deleting a bot cancels its running reviewers without telling the lead"),
    ),
  ).toBe(false);
  expect(
    sameFinding(
      f("src/c.ts", 10, "The cache key omits tenantId, leaking another workspace's data"),
      f("src/c.ts", 11, "The cache key is never invalidated after settings change"),
    ),
  ).toBe(false);
});

test("code enforcement: models never block on CI-owned checks and round 2+ never raises new blockers on unchanged round-1 code", () => {
  expect(isCiOwned({ claim: "TS2322: Type 'string' is not assignable to type 'number'" })).toBe(true);
  expect(isCiOwned({ claim: "eslint error: unused import foo in bar.ts" })).toBe(true);
  expect(isCiOwned({ claim: "cargo check fails: syntax error in main.rs" })).toBe(true);
  expect(isCiOwned({ claim: "bun run check fails on typecheck" })).toBe(true);
  expect(isCiOwned({ claim: "scripts/check.sh fails on lint" })).toBe(true);
  expect(isCiOwned({ claim: "CI test job fails on this branch" })).toBe(true);
  expect(isCiOwned({ claim: "Refund path double-counts discount on multi-currency invoices" })).toBe(false);
  // Real runtime bugs — even with generic phrases like formatting error, type check, flow error, unused parameter,
  // import order, parse/syntax error, type mismatch, or fails to build with — are NEVER CI-owned.
  for (const runtimeClaim of [
    "The config parser's YAML parse error is swallowed and the default (empty) allowlist is used, letting every caller through",
    "Unescaped quote in the title produces an SQL syntax error and the insert fails, losing the PR row",
    "JSON.parse throws a parse error on an empty body, so the handler returns 500 to the phone",
    "A string/number type mismatch at runtime makes the lookup always miss",
    "At runtime require() throws cannot find module 'sharp' and the server crashes on start",
    "The date formatting error shows yesterday's date to users east of UTC",
    "A currency formatting issue renders 1000 as 1.000 on the invoice, overcharging by 1000x",
    "The webhook handler does no type check on the payload, so a crafted body reaches the SQL query",
    "A control flow error in the retry loop skips the final attempt and drops the message",
    "The unused parameter limit means pagination returns every row and the request times out",
    "The URL builder fails to build with a trailing slash, so every share link 404s",
    "Module import order makes the config load before env is set, so the secret is undefined",
    "scripts/check.sh ignores --wait when pid is stale",
  ]) {
    expect(isCiOwned({ claim: runtimeClaim })).toBe(false);
  }
  // Three companies agreeing on a currency formatting bug (with repro {command, output}, no test body) MUST block!
  const currencyClaim = "A currency formatting issue renders 1000 as 1.000 on the invoice, overcharging by 1000x";
  const currencyBlocked = mergeCouncil(
    [
      {
        taskId: "T1",
        lane: "claude",
        company: "claude",
        model: "claude-opus-5-5",
        findings: [f("src/inv.ts", 20, currencyClaim, { repro: { command: "bun test inv.test.ts", output: "expected 1000, got 1.000" } })],
      },
      { taskId: "T2", lane: "google", company: "google", model: "gemini-4-neon", findings: [f("src/inv.ts", 21, currencyClaim)] },
      { taskId: "T3", lane: "openai", company: "openai", model: "gpt-6.3-astra", findings: [f("src/inv.ts", 20, currencyClaim)] },
    ],
    [],
    { connectedCompanies: 3 },
  );
  expect(currencyBlocked.length).toBe(1);
  expect(currencyBlocked[0]!.bucket).toBe("must");
  expect(currencyBlocked[0]!.why).toBe("two");
  expect(currencyBlocked[0]!.companies).toEqual(["claude", "google", "openai"]);
  expect(forWriter(currencyBlocked).length).toBe(1);

  // Even when 2 companies agree on a pure CI tool/code error (even with a repro.test body), it stays a Note!
  const ciMerged = mergeCouncil(
    [
      { taskId: "T1", lane: "claude", company: "claude", model: "claude-opus-5-5", findings: [f("a.ts", 10, "TS2322: Type 'string' is not assignable to type 'number'", { repro: REPRO })] },
      { taskId: "T2", lane: "google", company: "google", model: "gemini-4-neon", findings: [f("a.ts", 10, "TS2322: Type 'string' is not assignable to type 'number'")] },
    ],
    [],
    { connectedCompanies: 2 },
  );
  expect(ciMerged[0]!.bucket).toBe("note");
  expect(ciMerged[0]!.counts).toBe(false);
  expect(ciMerged[0]!.why).toBe("ci_owned");

  // Round 2+: diff only touched lines 20-22 of a.ts.
  const diff = [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -20,2 +20,3 @@",
    " keep",
    "+fixedLine()",
    "+secondLine()",
  ].join("\n");
  const changed = parseDiffRanges(diff);
  const earlierMust = [f("a.ts", 5, "Old must-fix on line 5 still unfixed")];
  const round2 = mergeCouncil(
    [
      {
        taskId: "T3",
        lane: "claude",
        company: "claude",
        model: "claude-opus-5-5",
        findings: [
          // Brand-new blocker on unchanged line 10 -> demoted to Note!
          f("a.ts", 10, "New finding on untouched round-1 code"),
          // Earlier open must-fix on unchanged line 5 -> STILL allowed to block!
          f("a.ts", 5, "Old must-fix on line 5 still unfixed"),
          // Brand-new blocker on line 21 (changed since round 1) -> STILL allowed to block!
          f("a.ts", 21, "New bug introduced in the fix"),
        ],
      },
      {
        taskId: "T4",
        lane: "google",
        company: "google",
        model: "gemini-4-neon",
        findings: [
          f("a.ts", 10, "New finding on untouched round-1 code"),
          f("a.ts", 5, "Old must-fix on line 5 still unfixed"),
          f("a.ts", 21, "New bug introduced in the fix"),
        ],
      },
    ],
    [],
    { round: 2, changedSinceRound1: changed, earlierMustFixes: earlierMust, connectedCompanies: 2 },
  );
  const byLine = Object.fromEntries(round2.map((m) => [m.finding.line, [m.bucket, m.why]]));
  expect(byLine).toEqual({
    10: ["note", "unchanged"],
    5: ["must", "two"],
    21: ["must", "two"],
  });
});

test("riskOf: person paths & data deletion trigger at any size; >400 lines, Unsure:, reverts, and instructions steer; writerProfile ignored", () => {
  const mf = (path: string) => ({ path, status: "modified" as const });
  // 1-line migration / auth / data deletion triggers council (no 50-line floor).
  expect(riskOf({ files: [mf("db/migrations/001.sql")], changedLines: 1, revertedFiles: [] })).toContain("touches");
  expect(riskOf({ files: [mf("src/users/purge_records.ts")], changedLines: 2, revertedFiles: [] })).toContain("data deletion");
  // >400 lines triggers council.
  expect(riskOf({ files: [mf("src/ui/table.ts")], changedLines: 401, revertedFiles: [] })).toContain("401 lines");
  // Unsure: doubt triggers council; Unsure: nothing does not.
  expect(riskOf({ files: [mf("src/a.ts")], changedLines: 10, unsure: "cache invalidation under concurrency", revertedFiles: [] })).toContain("doubt");
  expect(riskOf({ files: [mf("src/a.ts")], changedLines: 10, unsure: undefined, revertedFiles: [] })).toBeUndefined();
  // 30-day revert overlap triggers council.
  expect(riskOf({ files: [mf("src/pay/x.ts")], changedLines: 5, revertedFiles: ["src/pay/x.ts"] })).toContain("revert");
  // writerProfile !== defaultProfile no longer triggers council!
  expect(
    riskOf({
      files: [mf("src/ui/button.ts")],
      changedLines: 10,
      revertedFiles: [],
      writerProfile: "fast",
      defaultProfile: "high",
    }),
  ).toBeUndefined();
  // Bot instructions steer council on and off.
  expect(
    riskOf({
      files: [mf("src/tax/calc.ts")],
      changedLines: 5,
      revertedFiles: [],
      instructions: ["Every model reviews anything that touches tax."],
    }),
  ).toContain("instructions");
  expect(
    riskOf({
      files: [mf("docs/guide.md")],
      changedLines: 500,
      revertedFiles: [],
      instructions: ["No council on docs/."],
    }),
  ).toBeUndefined();
});

test("riskOf: the line Settings offers, Every model reviews every pull request., calls the council on any PR; a scoped line only on its scope", () => {
  const small = (path: string, instructions: string[]) => riskOf({ files: [{ path, status: "modified" as const }], changedLines: 5, revertedFiles: [], instructions });
  expect(small("src/a.ts", ["Use pnpm.\nEvery model reviews every pull request."])).toContain("instructions");
  expect(small("docs/guide.md", ["All models review every PR."])).toContain("instructions");
  expect(small("src/a.ts", ["Use the council on every change."])).toContain("instructions");
  expect(small("src/a.ts", ["Every model reviews anything that touches tax."])).toBeUndefined();
  expect(small("src/a.ts", ["Use pnpm."])).toBeUndefined();
});

test("single-company proof step: breaker refuting turns blocker into follow-up for lead and PR merges; cross-company check upholds into must-fix", async () => {
  const mkModel = (id: string, company: "claude" | "google", name: string): AiModel => ({
    id,
    company,
    name,
    efforts: ["high"],
    defaultEffort: "high",
  });
  // 1. One company connected -> unproved blocker spawns breaker proof task; breaker fails to reproduce -> follow-up to lead, PR merges.
  const one = lab({
    models: [mkModel("claude-opus-5-5", "claude", "Opus 5.5")],
  });
  one.k.pr(10, "fleetd/T10-a", { "a.ts": "export const x = 1;\n" });
  const c1 = await one.k.enqueue(10);
  await one.report("T50", c1.headSha, [f("a.ts", 1, "Unproved race condition in export")]);
  // Waiting on breaker proof task T51 (not sent to writer yet!).
  expect(one.k.host.spawns.length).toBe(2);
  expect(one.k.host.spawns[1]!.lane).toBe("breaker");
  expect(one.k.host.sends.length).toBe(0);
  expect(one.k.change(10).state).toBe("reviewing");
  // Breaker reports with no repro -> refuted -> becomes Follow-up sent to lead, PR becomes ready and merges!
  await one.report("T51", c1.headSha, []);
  expect(one.k.host.wakes.some((w) => w.includes("start a task:") && w.includes("Unproved race condition"))).toBe(true);
  expect(one.k.host.sends.length).toBe(0);
  await one.k.settle();
  expect(one.k.change(10).state).toBe("merged");

  // 2. Two companies connected -> unproved Claude blocker spawns Google check; Google upholds -> Must fix sent to writer!
  const two = lab({
    models: [mkModel("claude-opus-5-5", "claude", "Opus 5.5"), mkModel("gemini-4-neon", "google", "Gemini 4 Neon")],
  });
  two.k.pr(11, "fleetd/T11-a", { "a.ts": "export const y = 2;\n" });
  const c2 = await two.k.enqueue(11);
  await two.report("T50", c2.headSha, [f("a.ts", 1, "Double-counts fee on retry")], { company: "claude", model: "claude-opus-5-5" });
  expect(two.k.host.spawns.length).toBe(2);
  expect(two.k.host.spawns[1]!.lane).toBe("check");
  expect(two.k.host.spawns[1]!.company).toBe("google");
  await two.report("T51", c2.headSha, [f("a.ts", 1, "Double-counts fee on retry")], { company: "google", model: "gemini-4-neon" });
  expect(two.k.host.sends.length).toBe(1);
  expect(two.k.host.sends[0]![0]).toBe("T11");
  expect(two.k.host.sends[0]![1]).toContain("Double-counts fee on retry");
});

test("round limit 3 stops at needs-you (heldFor='review'), blocks further reviews, and review_choose enforces person-only Merge as is", async () => {
  const { k, reviews, report, toldPerson } = lab({ goal: "Add refund tax calculation without touching billing." });
  k.pr(20, "fleetd/T20-a", { "a.ts": "line1\nline2\n" }, { body: "SECRET PR DESCRIPTION NEVER SHOWN\n\nUnsure: refund rounding" });
  const c1 = await k.enqueue(20);
  // Prompt shows brief's goal and Unsure line, never the PR description.
  expect(k.host.spawns[0]!.prompt).toContain("Add refund tax calculation without touching billing.");
  expect(k.host.spawns[0]!.prompt).toContain("refund rounding");
  expect(k.host.spawns[0]!.prompt).not.toContain("SECRET PR DESCRIPTION NEVER SHOWN");

  // Round 1 blocked (PR has Unsure: so 1-company council spawns Claude T50 + breaker T51).
  await report("T50", c1.headSha, [
    f("a.ts", 1, "Bug one in round one", { repro: REPRO }),
    { severity: "nonBlocking", path: "a.ts", line: 2, claim: "Private folded note never sent to writer" },
  ]);
  await report("T51", c1.headSha, []);
  expect(k.host.sends.at(-1)![1]).toContain("Bug one in round one");
  expect(k.host.sends.at(-1)![1]).not.toContain("Private folded note never sent to writer");

  // Round 2: delta prompt includes earlier must-fix (only blocking company Claude T52 reruns); blocked on bug two.
  k.pr(20, "fleetd/T20-a", { "a.ts": "line1-fix\nline2\nline3\n" }, { body: "SECRET PR DESCRIPTION NEVER SHOWN\n\nUnsure: refund rounding" });
  await k.settle();
  expect(k.host.spawns.at(-1)!.prompt).toContain("This PR was reviewed before");
  expect(k.host.spawns.at(-1)!.prompt).toContain("Bug one in round one");
  await report("T52", k.change(20).headSha, [f("a.ts", 3, "Bug two introduced in fix", { repro: REPRO })]);

  // Round 3: blocked on bug three -> hits MAX_ROUNDS (3) -> stops at needs-you!
  k.pr(20, "fleetd/T20-a", { "a.ts": "line1-fix\nline2\nline3-fix\nline4\n" }, { body: "SECRET PR DESCRIPTION NEVER SHOWN\n\nUnsure: refund rounding" });
  await k.settle();
  await report("T53", k.change(20).headSha, [f("a.ts", 4, "Bug three introduced in round 3", { repro: REPRO })]);

  const held = k.change(20);
  expect(held.state).toBe("reviewing");
  expect(heldFor(held)).toBe("review");
  // Never posts a chat line to the person; wakes the bot's lead instead.
  expect(toldPerson).toEqual([]);
  expect(k.host.wakes.some((w) => w.includes("Review reached 3 rounds"))).toBe(true);
  const rec = getCouncil(k.db.conn, held.changeId);
  expect(rec?.needsYou?.limit).toBe("rounds");
  expect(rec?.snapshot?.verdict).toBe("needs-you");
  expect(rec?.snapshot?.ask?.choices.map((x) => [x.id, x.personOnly ?? false])).toEqual([
    ["round", false],
    ["merge", true],
  ]);

  // No new reviewer starts while held at needs-you (even on step or new push).
  const spawnsBefore = k.host.spawns.length;
  await k.settle();
  expect(k.host.spawns.length).toBe(spawnsBefore);

  // Lead trying "merge" is REFUSED!
  await expect(reviews.choose(REPO, 20, "merge", { by: "lead", isPerson: false })).rejects.toThrow("Only a person may choose Merge as is.");

  // Choice "round" grants 1 extra round (4 total), reads as "reviewing" (never "approved"), stays reviewing across train ticks, and sends must-fixes to the writer.
  const afterRound = await reviews.choose(REPO, 20, "round", { by: "lead", isPerson: false });
  expect(afterRound.rounds).toBe(MAX_ROUNDS + 1);
  expect(afterRound.verdict).toBe("reviewing");
  expect(afterRound.line).toBe("Reviewing round 3 of 4.");
  expect(k.host.sends.at(-1)![1]).toContain("Bug three introduced in round 3");
  await k.settle();
  expect(k.change(20).state).toBe("reviewing");
  expect(getCouncil(k.db.conn, held.changeId)?.snapshot?.verdict).toBe("reviewing");
  k.pr(20, "fleetd/T20-a", { "a.ts": "line1-fix\nline2\nline3-fix\nline4-fix\n" });
  await k.settle();
  expect(k.host.spawns.length).toBe(spawnsBefore + 1);

  // Person can override lead's choice mid-flight with "merge": open must-fixes become follow-up tasks and PR merges!
  const afterMerge = await reviews.choose(REPO, 20, "merge", { by: "Alice", isPerson: true });
  expect(afterMerge.verdict).toBe("approved");
  expect(k.host.wakes.some((w) => w.includes("chose Merge as is") && w.includes("start a task:"))).toBe(true);
  await k.settle();
  expect(k.change(20).state).toBe("merged");
});

test("repeat must-fix and grown fix rounds continue without size-budget or repeat holds; only round limit wakes the lead", async () => {
  const { k, reviews, report, toldPerson } = lab();
  const tenLines = Array.from({ length: 10 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
  k.pr(21, "fleetd/T21-a", { "big.ts": tenLines });
  await k.enqueue(21);
  // Round 1: must-fix A.
  await report("T50", k.change(21).headSha, [f("big.ts", 1, "Token leak in auth header", { repro: REPRO })]);
  // Fix 1 grows the diff far past 130 lines: NOT stopped by any size budget; reviewer spawns normally.
  const huge = Array.from({ length: 160 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
  k.pr(21, "fleetd/T21-a", { "big.ts": huge });
  await k.settle();
  expect(k.host.spawns.length).toBe(2);
  // Round 2: same must-fix A comes back -> gets another fix round (not stopped early).
  await report("T51", k.change(21).headSha, [f("big.ts", 1, "Token leak in auth header", { repro: REPRO })]);
  expect(getCouncil(k.db.conn, k.change(21).changeId)?.needsYou).toBeUndefined();
  // Round 3: same must-fix A again -> hits round limit (3), wakes lead with no chat line to person.
  k.pr(21, "fleetd/T21-a", { "big.ts": `${huge}// fix2\n` });
  await k.settle();
  await report("T52", k.change(21).headSha, [f("big.ts", 1, "Token leak in auth header", { repro: REPRO })]);

  const held = k.change(21);
  const rec = getCouncil(k.db.conn, held.changeId);
  expect(rec?.needsYou?.limit).toBe("rounds");
  expect(toldPerson).toEqual([]);
  expect(heldFor(held)).toBe("review");
  expect(k.host.wakes.some((w) => w.includes("Review reached 3 rounds"))).toBe(true);

  // Lead grants one more round, writer fixes, PR merges.
  const afterRound = await reviews.choose(REPO, 21, "round", { by: "lead", isPerson: false });
  expect(afterRound.verdict).toBe("reviewing");
  k.pr(21, "fleetd/T21-a", { "big.ts": `${huge}// fix3\n` });
  await k.settle();
  await report("T53", k.change(21).headSha, [], { resolved: [{ id: "M1", status: "fixed", why: "fixed" }] });
  await k.settle();
  expect(k.change(21).state).toBe("merged");
});

test("review_read hides sibling council members' verdicts on the same patch, while exposing earlier rounds' blocking findings (not notes)", async () => {
  const t = testHub();
  const db = t.hub.db;
  const prUrl = "https://github.com/acme/web/pull/5";
  const sha1 = "a".repeat(40);
  const sha2 = "b".repeat(40);
  const insertTask = (id: string, kind: "review" | "write") =>
    db.conn
      .query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, data) VALUES (?1, ?2, ?3, 'W1', 'running', ?4)")
      .run(
        Number(id.slice(1)),
        PROJECT.machineId,
        PROJECT.projectId,
        JSON.stringify({ taskId: id, projectRef: PROJECT, workstreamId: "W1", kind, state: "running", title: id, pr: prUrl }),
      );
  insertTask("T10", "review");
  insertTask("T11", "review");
  insertTask("T12", "review");
  insertTask("T99", "write");

  // Seed review tasks: T10 (round 1), T11 & T12 (siblings on patch p2 / sha2).
  db.conn
    .query("INSERT INTO review_tasks (task_id, change_id, role, patch_id, lane, company, model) VALUES (?1, 'X1', 'panel', ?2, ?3, ?4, ?5)")
    .run("T10", "p1", "claude", "claude", "claude-opus-5-5");
  db.conn
    .query("INSERT INTO review_tasks (task_id, change_id, role, patch_id, lane, company, model) VALUES (?1, 'X1', 'panel', ?2, ?3, ?4, ?5)")
    .run("T11", "p2", "claude", "claude", "claude-opus-5-5");
  db.conn
    .query("INSERT INTO review_tasks (task_id, change_id, role, patch_id, lane, company, model) VALUES (?1, 'X1', 'panel', ?2, ?3, ?4, ?5)")
    .run("T12", "p2", "google", "google", "gemini-4-neon");

  // Record round 1 verdict (1 blocking + 1 note) and T11's verdict on patch p2 (verdicts.record also stamps company/model!).
  const v1 = await record(
    t.hub,
    { projectRef: PROJECT, by: "task:T10", task: "T10" },
    {
      prHeadSha: sha1,
      blocking: 1,
      nonBlocking: 1,
      summary: "round 1: one blocker in a.ts and one folded note",
      findings: [
        f("a.ts", 1, "Round 1 blocker"),
        { severity: "nonBlocking", path: "a.ts", line: 2, claim: "Round 1 folded note" },
      ],
    },
  );
  expect([v1.company, v1.model]).toEqual(["claude", "claude-opus-5-5"]);
  await record(
    t.hub,
    { projectRef: PROJECT, by: "task:T11", task: "T11" },
    {
      prHeadSha: sha2,
      blocking: 1,
      nonBlocking: 0,
      summary: "sibling claude verdict on p2, one blocker found",
      findings: [f("a.ts", 3, "Sibling secret finding on p2")],
    },
  );

  // Sibling T12 on patch p2 CANNOT see T11's same-patch verdict, and sees only blocking findings from round 1 (never notes)!
  const forSibling = reviewRead(t.hub, { projectRef: PROJECT, by: "task:T12", agent: { kind: "task", taskId: "T12" } }, {});
  expect(forSibling.prs[0]!.reviews.map((v) => v.taskId)).toEqual(["T10"]);
  expect(forSibling.prs[0]!.reviews[0]!.items?.map((x) => x.claim)).toEqual(["Round 1 blocker"]);

  // A non-reviewer (the PR author T99) sees the latest head's verdict (T11 on p2), which sibling T12 was blinded from!
  const forAuthor = reviewRead(t.hub, { projectRef: PROJECT, by: "task:T99", agent: { kind: "task", taskId: "T99" } }, {});
  expect(forAuthor.prs[0]!.reviews.map((v) => v.taskId)).toEqual(["T11"]);
});

test("review_choose MCP tool & lead call + PrRow.council on pr_list/pr_get + putCouncilSnapshot", async () => {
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
    workstreamId: "W1",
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

  // Seed a needs-you council snapshot via putCouncilSnapshot (same helper phone-lab.sh uses).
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
            foundBy: ["claude"],
            members: [{ taskId: "T1", lane: "claude", company: "claude", model: "claude-opus-5-5" }],
            companies: ["claude"],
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
  putCouncilSnapshot(hub.db.conn, change.changeId, seeded, k.clock.ms);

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
    by: "Proven by a failing test",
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

  // Seeded needs-you PR (no review_rounds or review_tasks rows): choosing "round" reads as "reviewing", NEVER "approved"!
  const humanRound = (await tools.call(hub, caller("operate", true), "review_choose", { repo: REPO, number: 7, choice: "round" })) as {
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

  // Re-seed needs-you and verify person "merge" succeeds and returns updated approved council!
  putCouncilSnapshot(hub.db.conn, change.changeId, seeded, k.clock.ms);
  const humanMerge = (await tools.call(hub, caller("operate", true), "review_choose", { repo: REPO, number: 7, choice: "merge" })) as {
    output?: { choice: string; council: typeof seeded; next?: string };
    error?: unknown;
  };
  expect(humanMerge.error).toBeUndefined();
  expect(humanMerge.output?.choice).toBe("merge");
  expect(humanMerge.output?.council.verdict).toBe("approved");
  expect(humanMerge.output?.next).toContain("moving to merge");
});

test("review.reviewer and review.delta prompts encode council rules (goal, outOfScope, CI-owned, round 1, no PR description)", () => {
  const t = testHub();
  const set = new Prompts(t.hub.db).current();
  const reviewer = set.render("review.reviewer", {
    prUrl: "https://github.com/acme/web/pull/1",
    repo: "acme/web",
    prNumber: 1,
    headSha: "abc1234",
  });
  expect(reviewer).toContain("do not read the PR description");
  expect(reviewer).toContain("outOfScope: true");
  expect(reviewer).toContain("CI already checks");
  expect(reviewer).toContain("Report everything in round 1");

  const delta = set.render("review.delta", { reviewedSha: "old123", headSha: "new456" });
  expect(delta).toContain("Review only what changed since old123");
  expect(delta).toContain("code unchanged since round 1");
  expect(delta).toContain("`resolved`");
  expect(delta).toContain("outOfScope: true");
  expect(delta).toContain("what CI checks");
});

test("stable must-fix ids: round 2+ matches by id, not wording — reworded still-open must-fix on unchanged lines stays must-fix and triggers repeat after 2 fixes", async () => {
  // 1. Unit mergeCouncil tests for id-based resolution rules.
  const onlyOtherChanged = parseDiffRanges(
    ["diff --git a/src/other.ts b/src/other.ts", "--- a/src/other.ts", "+++ b/src/other.ts", "@@ -1,1 +1,2 @@", " a", "+b"].join("\n"),
  );
  const authChanged = parseDiffRanges(
    ["diff --git a/src/auth.ts b/src/auth.ts", "--- a/src/auth.ts", "+++ b/src/auth.ts", "@@ -10,1 +10,1 @@", "-old", "+new"].join("\n"),
  );
  const m1 = { id: "M1", path: "src/auth.ts", line: 10, claim: "Session token leaks to stdout" };

  // Reviewer's repro: M1 on unchanged line 10 is still open, completely reworded (0 shared tokens!) -> MUST stay must-fix with mustFixId "M1"!
  const rewordedOpen = mergeCouncil(
    [
      {
        taskId: "T2",
        lane: "claude",
        company: "claude",
        model: "claude-opus-5-5",
        findings: [f("src/auth.ts", 10, "Bearer credential is printed to process logs on every request")],
        resolved: [{ id: "M1", status: "open", why: "still printed to stdout" }],
      },
    ],
    [],
    { round: 2, changedSinceRound1: onlyOtherChanged, earlierMustFixes: [m1], connectedCompanies: 2 },
  );
  expect(rewordedOpen.length).toBe(1);
  expect(rewordedOpen[0]).toMatchObject({ bucket: "must", counts: true, mustFixId: "M1" });

  // Answering `open` by id with findings: [] STILL keeps M1 must-fix!
  const openWithoutFinding = mergeCouncil(
    [
      {
        taskId: "T3",
        lane: "claude",
        company: "claude",
        model: "claude-opus-5-5",
        findings: [],
        resolved: [{ id: "M1", status: "open", why: "caller still dumps the token" }],
      },
    ],
    [],
    { round: 2, changedSinceRound1: authChanged, earlierMustFixes: [m1], connectedCompanies: 2 },
  );
  expect(openWithoutFinding.length).toBe(1);
  expect(openWithoutFinding[0]).toMatchObject({ bucket: "must", counts: true, mustFixId: "M1", why: "still_open" });
  expect(openWithoutFinding[0]!.finding.claim).toBe("Session token leaks to stdout");

  // Unchanged lines with NO `fixed` answer keeps M1 open; explicit `fixed` by id marks it Fixed even on unchanged lines!
  const unchangedSilent = mergeCouncil(
    [{ taskId: "T4", lane: "claude", company: "claude", model: "claude-opus-5-5", findings: [] }],
    [],
    { round: 2, changedSinceRound1: onlyOtherChanged, earlierMustFixes: [m1], connectedCompanies: 2 },
  );
  expect(unchangedSilent.length).toBe(1);
  expect(unchangedSilent[0]).toMatchObject({ bucket: "must", counts: true, mustFixId: "M1", why: "still_open" });

  const unchangedFixed = mergeCouncil(
    [
      {
        taskId: "T5",
        lane: "claude",
        company: "claude",
        model: "claude-opus-5-5",
        findings: [],
        resolved: [{ id: "M1", status: "fixed", why: "caller now redacts token before logging" }],
      },
    ],
    [],
    { round: 2, changedSinceRound1: onlyOtherChanged, earlierMustFixes: [m1], connectedCompanies: 2 },
  );
  expect(unchangedFixed).toEqual([]);

  // Omitting an earlier must-fix from `resolved` keeps M1 open even when its lines changed or diff info is absent.
  const changedSilent = mergeCouncil(
    [{ taskId: "T6", lane: "claude", company: "claude", model: "claude-opus-5-5", findings: [] }],
    [],
    { round: 2, changedSinceRound1: authChanged, earlierMustFixes: [m1], connectedCompanies: 2 },
  );
  expect(changedSilent.length).toBe(1);
  expect(changedSilent[0]).toMatchObject({ bucket: "must", counts: true, mustFixId: "M1", why: "still_open" });

  const noDiffSilent = mergeCouncil(
    [{ taskId: "T7", lane: "claude", company: "claude", model: "claude-opus-5-5", findings: [] }],
    [],
    { round: 2, earlierMustFixes: [m1], connectedCompanies: 2 },
  );
  expect(noDiffSilent.length).toBe(1);
  expect(noDiffSilent[0]).toMatchObject({ bucket: "must", counts: true, mustFixId: "M1", why: "still_open" });

  // Round-1 merge (e.g. after a lead resolve) also enforces earlierMustFixes on open/omission and clears on explicit fixed.
  const round1Open = mergeCouncil(
    [{ taskId: "T8", lane: "claude", company: "claude", model: "claude-opus-5-5", findings: [], resolved: [{ id: "m1", status: "open", why: "still leaks" }] }],
    [],
    { round: 1, earlierMustFixes: [m1], connectedCompanies: 1 },
  );
  expect(round1Open).toMatchObject([{ bucket: "must", counts: true, mustFixId: "M1", why: "still_open" }]);
  const round1Silent = mergeCouncil(
    [{ taskId: "T9", lane: "claude", company: "claude", model: "claude-opus-5-5", findings: [] }],
    [],
    { round: 1, earlierMustFixes: [m1], connectedCompanies: 1 },
  );
  expect(round1Silent).toMatchObject([{ bucket: "must", counts: true, mustFixId: "M1", why: "still_open" }]);
  const round1Fixed = mergeCouncil(
    [{ taskId: "T10", lane: "claude", company: "claude", model: "claude-opus-5-5", findings: [], resolved: [{ id: "M1", status: "fixed", why: "fixed" }] }],
    [],
    { round: 1, earlierMustFixes: [m1], connectedCompanies: 1 },
  );
  expect(round1Fixed).toEqual([]);

  // 2. End-to-end hub flow: Round 1 M1 -> Round 2 unchanged lines + totally reworded + resolved: open ->
  // stays open (NOT dropped as unchanged, NOT marked Fixed on PrCouncil) -> Round 3 totally reworded + resolved: open ->
  // stops at once with limit='repeat' -> writer fixes -> resolved: fixed -> PR merges and M1 shows Fixed once!
  const { k, reviews, report } = lab();
  k.pr(29, "fleetd/T29-a", { "src/auth.ts": "log(token);\n", "src/other.ts": "v1\n" });
  const c1 = await k.enqueue(29);
  // src/auth.ts is a person path -> 1-company council spawns Claude (T50) + breaker (T51).
  await report("T50", c1.headSha, [f("src/auth.ts", 1, "Session token leaks to stdout", { repro: REPRO })]);
  await report("T51", c1.headSha, []);

  // Round 2: writer only edits src/other.ts (src/auth.ts:1 is UNCHANGED!).
  k.pr(29, "fleetd/T29-a", { "src/auth.ts": "log(token);\n", "src/other.ts": "v2\n" });
  await k.settle();
  // Round 2 prompt names M1 and asks for fixed/open in `resolved`.
  expect(k.host.spawns.at(-1)!.prompt).toContain("M1:");
  expect(k.host.spawns.at(-1)!.prompt).toContain("`resolved`");
  await report(
    "T52",
    k.change(29).headSha,
    [f("src/auth.ts", 1, "Bearer credential is printed to process logs on every request")],
    { resolved: [{ id: "M1", status: "open", why: "src/auth.ts was untouched" }] },
  );
  // Stays blocked (sent back to writer), NOT dropped as unchanged, and PrCouncil shows ONE open M1 (not a false Fixed)!
  expect(k.change(29).state).toBe("reviewing");
  expect(k.host.sends.at(-1)![1]).toContain("Bearer credential is printed to process logs");
  const snap2 = getCouncil(k.db.conn, c1.changeId)?.snapshot!;
  expect(snap2.verdict).toBe("fixing");
  expect(snap2.findings.filter((x) => x.bucket === "must" && x.state === "open").length).toBe(1);
  expect(snap2.findings.filter((x) => x.bucket === "must" && x.state === "fixed").length).toBe(0);
  expect(snap2.findings[0]!.after).toBe("Back after 1 fix");

  // Round 3: writer still doesn't fix src/auth.ts; reviewer uses a THIRD completely different wording with resolved: open ->
  // stops at once with limit='repeat'!
  k.pr(29, "fleetd/T29-a", { "src/auth.ts": "log(token);\n", "src/other.ts": "v3\n" });
  await k.settle();
  await report(
    "T53",
    k.change(29).headSha,
    [f("src/auth.ts", 1, "Credentials are dumped to stderr on incoming calls")],
    { resolved: [{ id: "M1", status: "open", why: "still broken" }] },
  );
  expect(getCouncil(k.db.conn, c1.changeId)?.needsYou?.limit).toBe("rounds");
  expect(heldFor(k.change(29))).toBe("review");

  // Grant one more round, writer fixes caller, reviewer answers resolved: fixed (even without touching src/auth.ts) -> merges!
  await reviews.choose(REPO, 29, "round", { by: "lead", isPerson: false });
  k.pr(29, "fleetd/T29-a", { "src/auth.ts": "log(token);\n", "src/other.ts": "redactBeforeLog();\n" });
  await k.settle();
  await report("T54", k.change(29).headSha, [], {
    resolved: [{ id: "M1", status: "fixed", why: "caller redacts before logging" }],
  });
  const snap4 = getCouncil(k.db.conn, c1.changeId)?.snapshot!;
  expect(snap4.verdict).toBe("approved");
  expect(snap4.findings.filter((x) => x.bucket === "must" && x.state === "fixed").length).toBe(1);
  await k.settle();
  expect(k.change(29).state).toBe("merged");
});

test("lead resolve at round 2 checks against this patch's must-fixes, keeps them open on omission or open, and merges once marked fixed", async () => {
  const { k, reviews, report } = lab();
  const repro = { command: "bun test", output: "fail" };
  k.pr(30, "fleetd/T30-a", { "a.md": "a\n" });
  const c1 = await k.enqueue(30);
  // Round 1: M1 blocking.
  await report("T50", c1.headSha, [{ severity: "blocking", path: "a.md", line: 1, claim: "a.md:1 leaks the key", repro }]);
  // Round 2: writer pushes fix; T51 marks M1 fixed and raises new must-fix M2.
  k.pr(30, "fleetd/T30-a", { "b.md": "b\n" });
  await k.settle();
  const c2 = k.change(30);
  await report(
    "T51",
    c2.headSha,
    [{ severity: "blocking", path: "b.md", line: 1, claim: "b.md:1 drops the token", repro }],
    { resolved: [{ id: "M1", status: "fixed", why: "fixed" }] },
  );
  // Lead resolves on round 2's patch: fresh reviewer T52 is asked about M2 (not M1).
  // Omitting M2 from `resolved` keeps M2 open and holds the PR in reviewing.
  await reviews.resolved(k.change(30));
  await k.settle();
  expect(k.host.spawns.at(-1)!.prompt).toContain("M2:");
  expect(k.host.spawns.at(-1)!.prompt).not.toContain("M1:");
  await report("T52", c2.headSha, []);
  await k.settle();
  expect(k.change(30).state).toBe("reviewing");

  // Lead resolves again: marking M2 open with no new finding keeps the PR in reviewing.
  await reviews.resolved(k.change(30));
  await k.settle();
  await report("T53", c2.headSha, [], { resolved: [{ id: "M2", status: "open", why: "still drops the token" }] });
  await k.settle();
  expect(k.change(30).state).toBe("reviewing");

  // Lead resolves again: marking M2 fixed lets the PR merge (never resurrecting M1).
  await reviews.resolved(k.change(30));
  await k.settle();
  await report("T54", c2.headSha, [], { resolved: [{ id: "M2", status: "fixed", why: "fixed" }] });
  await k.settle();
  expect(k.change(30).state).toBe("merged");
});

test("lead resolve at round 1 keeps M1 open on open answer or omission and merges once marked fixed", async () => {
  const { k, reviews, report } = lab();
  const repro = { command: "bun test", output: "fail" };
  k.pr(31, "fleetd/T31-a", { "a.md": "a\n" });
  const c1 = await k.enqueue(31);
  // Round 1: M1 blocking.
  await report("T50", c1.headSha, [{ severity: "blocking", path: "a.md", line: 1, claim: "a.md:1 leaks the key", repro }]);
  expect(k.change(31).state).toBe("reviewing");

  // Lead resolves on the round-1 patch: fresh reviewer T51 is asked about M1.
  // Answering M1 `open` with no new finding keeps the PR in reviewing.
  await reviews.resolved(k.change(31));
  await k.settle();
  expect(k.host.spawns.at(-1)!.prompt).toContain("M1:");
  await report("T51", c1.headSha, [], { resolved: [{ id: "M1", status: "open", why: "still leaks the key" }] });
  await k.settle();
  expect(k.change(31).state).toBe("reviewing");

  // Lead resolves again: omitting M1 from `resolved` also keeps the PR in reviewing.
  await reviews.resolved(k.change(31));
  await k.settle();
  expect(k.host.spawns.at(-1)!.prompt).toContain("M1:");
  await report("T52", c1.headSha, []);
  await k.settle();
  expect(k.change(31).state).toBe("reviewing");

  // Lead resolves again: marking M1 fixed lets the PR merge.
  await reviews.resolved(k.change(31));
  await k.settle();
  await report("T53", c1.headSha, [], { resolved: [{ id: "M1", status: "fixed", why: "fixed" }] });
  await k.settle();
  expect(k.change(31).state).toBe("merged");
});

test("one checker per round: N>1 findings with a duplicate pair spawn one checker, merge duplicates, and enforce per-id verdicts", async () => {
  const mkModel = (id: string, company: "claude" | "google" | "openai", name: string): AiModel => ({
    id,
    company,
    name,
    efforts: ["high"],
    defaultEffort: "high",
  });
  const models = [
    mkModel("claude-opus-5-5", "claude", "Opus 5.5"),
    mkModel("gemini-4-neon", "google", "Gemini 4 Neon"),
    mkModel("gpt-6.3-astra", "openai", "GPT-6.3 Astra"),
  ];

  // 1. Pure helpers: checkBatchTitle, planChecks, resolveCheckVerdicts, and mergeCouncil duplicateOf + blocking/outOfScope.
  expect(checkBatchTitle("check", 11, 2649)).toBe("Checking 11 findings on #2649");
  expect(checkBatchTitle("check", 1, 2649)).toBe("Checking 1 finding on #2649");
  expect(checkBatchTitle("breaker", 3, 2649)).toBe("Proving 3 findings on #2649");

  const googleLane: LaneVerdict = {
    taskId: "T10",
    lane: "google",
    company: "google",
    model: "gemini-4-neon",
    findings: [
      f("src/auth/session.ts", 10, "Expired session token still authenticates API requests"),
      f("src/auth/middleware.ts", 88, "Middleware lets expired tokens pass into handlers"),
      f("src/auth/cache.ts", 22, "Concurrent refresh races on token cache"),
      f("src/auth/format.ts", 5, "Helper name is slightly misleading"),
      f("src/billing/legacy.ts", 30, "Unrelated legacy invoice calculation drops cents"),
    ],
  };
  const openaiLane: LaneVerdict = {
    taskId: "T11",
    lane: "openai",
    company: "openai",
    model: "gpt-6.3-astra",
    findings: [f("src/auth/verify.ts", 45, "Token expiry timestamp is never compared to now")],
  };
  const pending = needsProof(mergeCouncil([googleLane, openaiLane], [], { connectedCompanies: 3 }));
  expect(pending.length).toBe(6);

  // Google + OpenAI findings in a 3-company council plan into ONE Opus checker (cross-company for all 6).
  const batches = planChecks(pending, chosenMembers(picksOf(models)));
  expect(batches.length).toBe(1);
  expect(batches[0]!.kind).toBe("check");
  expect(batches[0]!.member.company).toBe("claude");
  expect(batches[0]!.member.model).toBe("claude-opus-5-5");
  expect(batches[0]!.items.map((x) => x.checkId)).toEqual(["F1", "F2", "F3", "F4", "F5", "F6"]);

  const resolved = resolveCheckVerdicts(
    batches[0]!.items.map((x) => ({ taskId: x.taskId, n: x.n, kind: "check", checkId: x.checkId })),
    {
      blocking: 1,
      summary: "F1 upheld (F2 and F6 are duplicates of F1), F3 refuted, F4 non-blocking, F5 out of scope.",
      checks: [
        { id: "F1", verdict: "upheld", blocking: true, evidence: "Confirmed: exp claim is never checked against clock." },
        { id: "F2", verdict: "upheld", blocking: true, duplicateOf: "F1", evidence: "Same missing expiry check as F1." },
        { id: "F3", verdict: "refuted", blocking: false, evidence: "Refresh map is guarded by Mutex." },
        { id: "F4", verdict: "upheld", blocking: false, evidence: "Naming preference only; behavior is correct." },
        { id: "F5", verdict: "upheld", blocking: true, outOfScope: true, evidence: "Real bug in legacy billing, outside auth brief." },
        { id: "F6", verdict: "refuted", duplicateOf: "F1", evidence: "Same bug as F1 from another reviewer." },
      ],
    },
  );
  const proofs = resolved.map((r) => ({
    taskId: r.taskId,
    n: r.n,
    kind: "check" as const,
    company: "claude" as const,
    model: "claude-opus-5-5",
    outcome: r.outcome,
    blocking: r.blocking,
    outOfScope: r.outOfScope,
    ...(r.duplicateOf !== undefined ? { duplicateOf: r.duplicateOf } : {}),
    why: r.why,
  }));
  const merged = mergeCouncil([googleLane, openaiLane], proofs, { connectedCompanies: 3 });

  // F1 + F2 (Google) + F6 (OpenAI) merged into ONE Must fix (2 distinct companies -> why: "two"), never 3 duplicates!
  const musts = merged.filter((m) => m.bucket === "must");
  expect(musts.length).toBe(1);
  expect(musts[0]!.id).toBe("T10#1");
  expect(musts[0]!.why).toBe("two");
  expect(musts[0]!.companies).toEqual(["google", "openai"]);
  expect(musts[0]!.duplicateIds).toEqual(["T10#2", "T11#1"]);
  expect(musts[0]!.finding.claim).toContain("Expired session token");
  expect(musts[0]!.finding.claim).toContain("Middleware lets expired tokens pass");
  expect(musts[0]!.finding.claim).toContain("Token expiry timestamp is never compared");
  expect(musts[0]!.finding.evidence).toBe("Confirmed: exp claim is never checked against clock.");

  // Writer gets ONLY the 1 merged must-fix (never refuted F3, non-blocking F4, outOfScope F5, or duplicates F2/F6).
  expect(forWriter(merged).length).toBe(1);
  expect(notesOf(merged).map((m) => [m.id, m.why])).toEqual([["T10#4", "non_blocking"]]);
  expect(followupsOf(merged).map((m) => [m.id, m.why])).toEqual([
    ["T10#3", "unproven"],
    ["T10#5", "out_of_scope"],
  ]);

  // Contradiction & cycle guards on duplicateOf: upheld blocker pointing to refuted target is NOT dropped; cycle resolves cleanly.
  const guarded = mergeCouncil(
    [
      {
        taskId: "T20",
        lane: "google",
        company: "google",
        model: "gemini-4-neon",
        findings: [
          f("src/a.ts", 1, "Bug alpha"),
          f("src/b.ts", 2, "Bug beta"),
          f("src/c.ts", 3, "Cycle one"),
          f("src/d.ts", 4, "Cycle two"),
        ],
      },
    ],
    [
      { taskId: "T20", n: 1, kind: "check", company: "claude", outcome: "refuted", blocking: false, why: "false positive" },
      { taskId: "T20", n: 2, kind: "check", company: "claude", outcome: "upheld", blocking: true, duplicateOf: "T20#1", why: "real bug" },
      { taskId: "T20", n: 3, kind: "check", company: "claude", outcome: "upheld", blocking: true, duplicateOf: "T20#4", why: "same" },
      { taskId: "T20", n: 4, kind: "check", company: "claude", outcome: "upheld", blocking: true, duplicateOf: "T20#3", why: "same" },
    ],
    { connectedCompanies: 2 },
  );
  expect(guarded.filter((m) => m.bucket === "must").map((m) => m.id)).toEqual(["T20#2", "T20#3"]);

  // 2. End-to-end hub flow: risky PR with 4 single-company findings (including a duplicate pair, a refuted finding,
  // and a non-blocking upheld finding) starts ONE Opus checker ("Checking 4 findings on #31"), writer receives ONLY
  // the 1 merged upheld blocker, and round 2 keeps #2648's by-id rule for earlier must-fixes alongside batched checks!
  const env = lab({ models, goal: "Reject expired tokens on auth routes" });
  env.k.pr(31, "fleetd/T31-a", { "src/auth/token.ts": "export const ok = () => true;\n" });
  const c1 = await env.k.enqueue(31);
  // Council starts 3 lanes: Claude T50, Google T51, OpenAI T52.
  expect(env.k.host.spawns.length).toBe(3);

  await env.report("T50", c1.headSha, [], { company: "claude", model: "claude-opus-5-5" });
  await env.report(
    "T51",
    c1.headSha,
    [
      f("src/auth/token.ts", 1, "Expired token accepted by verifier"),
      f("src/auth/middleware.ts", 40, "Auth middleware accepts expired token"),
      f("src/auth/cache.ts", 12, "Stale cache entry never evicted"),
      f("src/auth/token.ts", 9, "Variable name could be clearer"),
    ],
    { company: "google", model: "gemini-4-neon" },
  );
  await env.report("T52", c1.headSha, [], { company: "openai", model: "gpt-6.3-astra" });

  // Exactly ONE checker agent spawned for all 4 findings (NOT 4!), on Opus, with plain title!
  expect(env.k.host.spawns.length).toBe(4);
  const checker = env.k.host.spawns[3]!;
  expect(checker.lane).toBe("check");
  expect(checker.company).toBe("claude");
  expect(checker.model).toBe("claude-opus-5-5");
  expect(checker.title).toBe("Checking 4 findings on #31");
  expect(checker.prompt).toContain("F1:");
  expect(checker.prompt).toContain("F2:");
  expect(checker.prompt).toContain("F3:");
  expect(checker.prompt).toContain("F4:");
  expect(checker.prompt).toContain("duplicateOf");
  expect(env.k.host.sends.length).toBe(0);

  // Checker T53 answers all 4 by id in `checks`: F1 upheld, F2 duplicate of F1, F3 refuted, F4 non-blocking.
  await env.report("T53", c1.headSha, [], {
    company: "claude",
    model: "claude-opus-5-5",
    summary: "F1 upheld (F2 duplicate of F1); F3 refuted; F4 non-blocking.",
    checks: [
      { id: "F1", verdict: "upheld", blocking: true, evidence: "token.ts:1 ignores exp timestamp." },
      { id: "F2", verdict: "upheld", blocking: true, duplicateOf: "F1", evidence: "Same missing exp check as F1." },
      { id: "F3", verdict: "refuted", blocking: false, evidence: "Cache TTL evicts on every read." },
      { id: "F4", verdict: "upheld", blocking: false, evidence: "Pure style preference." },
    ],
  });

  // Writer receives ONLY 1 must-fix (F1 + F2 merged with checker evidence), never F3 or F4!
  expect(env.k.host.sends.length).toBe(1);
  const writerMsg = env.k.host.sends[0]![1];
  expect(writerMsg).toContain("Expired token accepted by verifier");
  expect(writerMsg).toContain("Auth middleware accepts expired token");
  expect(writerMsg).toContain("token.ts:1 ignores exp timestamp.");
  expect(writerMsg).not.toContain("Stale cache entry never evicted");
  expect(writerMsg).not.toContain("Variable name could be clearer");

  // Lead gets follow-up ONLY for refuted F3 (never for duplicate F2 or non-blocking F4).
  const followupWake = env.k.host.wakes.find((w) => w.includes("start a task:"));
  expect(followupWake).toContain("Stale cache entry never evicted");
  expect(followupWake).not.toContain("Auth middleware accepts expired token");
  expect(followupWake).not.toContain("Variable name could be clearer");

  // Round 2: writer pushes; Google (the blocking company) omits M1 from `resolved` and raises 2 new blockers ->
  // M1 stays open by #2648's by-id rule (NOT sent to checker!), while the 2 new blockers go to ONE checker!
  env.k.pr(31, "fleetd/T31-a", { "src/auth/token.ts": "export const ok = (now: number) => now > 0;\nexport const extra = 1;\n" });
  await env.k.settle();
  const c2 = env.k.change(31);
  const round2Spawns = env.k.host.spawns.length;
  const r2TaskId = `T${50 + round2Spawns - 1}`;
  await env.report(
    r2TaskId,
    c2.headSha,
    [
      f("src/auth/token.ts", 2, "New helper extra overflows on negative input"),
      f("src/auth/token.ts", 1, "New check misses zero timestamp"),
    ],
    { company: "google", model: "gemini-4-neon" },
  );
  // ONE checker spawned for the 2 new findings (M1 stays open by id without needing a checker).
  expect(env.k.host.spawns.length).toBe(round2Spawns + 1);
  const r2Checker = env.k.host.spawns.at(-1)!;
  expect(r2Checker.title).toBe("Checking 2 findings on #31");
  const r2CheckTaskId = `T${50 + env.k.host.spawns.length - 1}`;
  await env.report(r2CheckTaskId, c2.headSha, [], {
    company: "claude",
    model: "claude-opus-5-5",
    summary: "Both new findings refuted.",
    checks: [
      { id: "F1", verdict: "refuted", blocking: false, evidence: "extra is constant 1" },
      { id: "F2", verdict: "refuted", blocking: false, evidence: "zero handled by caller" },
    ],
  });
  // M1 stayed open by id -> writer is still sent M1 (and NOT the refuted F1/F2)!
  expect(env.k.host.sends.length).toBe(2);
  expect(env.k.host.sends[1]![1]).toContain("Expired token accepted by verifier");
  expect(env.k.host.sends[1]![1]).not.toContain("New helper extra overflows");
});

test("when a round's batched checker ends without a verdict, all findings in its batch are refuted so the PR settles", async () => {
  const mkModel = (id: string, company: "claude" | "google", name: string): AiModel => ({
    id,
    company,
    name,
    efforts: ["high"],
    defaultEffort: "high",
  });
  const env = lab({
    models: [mkModel("claude-opus-5-5", "claude", "Opus 5.5"), mkModel("gemini-4-neon", "google", "Gemini 4 Neon")],
  });
  env.k.pr(32, "fleetd/T32-a", { "src/a.ts": "export const a = 1;\n" });
  const c1 = await env.k.enqueue(32);
  // Single reviewer (Claude T50) raises 3 unproved blockers -> ONE Google checker T51 ("Checking 3 findings on #32").
  await env.report(
    "T50",
    c1.headSha,
    [f("src/a.ts", 1, "First unproved claim"), f("src/a.ts", 20, "Second unproved claim"), f("src/a.ts", 40, "Third unproved claim")],
    { company: "claude", model: "claude-opus-5-5" },
  );
  expect(env.k.host.spawns.length).toBe(2);
  expect(env.k.host.spawns[1]!.title).toBe("Checking 3 findings on #32");

  // Checker T51 crashes without reporting -> all 3 rows refuted, PR merges cleanly (no deadlock!).
  env.k.host.tasks.set("T51", { ...env.k.host.tasks.get("T51")!, state: "failed", resultTail: "crashed" });
  await env.reviews.handle({ seq: 0, eventType: "task.failed", data: { taskId: "T51" } });
  await env.k.settle();
  expect(env.k.change(32).state).toBe("merged");
});

test("cross-company refuted, non-blocking, or out-of-scope duplicates linked by duplicateOf never become blocking must-fixes", () => {
  const google: LaneVerdict = {
    taskId: "T10",
    lane: "google",
    company: "google",
    model: "gemini-4-neon",
    findings: [
      f("src/a.ts", 1, "Bug alpha"),
      f("src/c.ts", 10, "Minor style issue"),
      f("src/e.ts", 20, "Legacy helper bug"),
    ],
  };
  const openai: LaneVerdict = {
    taskId: "T11",
    lane: "openai",
    company: "openai",
    model: "gpt-6.3-astra",
    findings: [
      f("src/b.ts", 50, "Bug alpha seen elsewhere"),
      f("src/d.ts", 60, "Same minor style issue"),
      f("src/f.ts", 70, "Same legacy helper bug"),
    ],
  };
  const merged = mergeCouncil(
    [google, openai],
    [
      // Both refuted and linked via duplicateOf -> MUST NOT become "two" must-fix!
      { taskId: "T10", n: 1, kind: "check", company: "claude", model: "claude-opus-5-5", outcome: "refuted", blocking: false, why: "false positive" },
      { taskId: "T11", n: 1, kind: "check", company: "claude", model: "claude-opus-5-5", outcome: "refuted", blocking: false, duplicateOf: "T10#1", why: "same" },
      // Both upheld non-blocking and linked via duplicateOf -> single note, never blocks!
      { taskId: "T10", n: 2, kind: "check", company: "claude", model: "claude-opus-5-5", outcome: "upheld", blocking: false, why: "style nit" },
      { taskId: "T11", n: 2, kind: "check", company: "claude", model: "claude-opus-5-5", outcome: "upheld", blocking: false, duplicateOf: "T10#2", why: "same nit" },
      // Both upheld outOfScope and linked via duplicateOf -> single follow-up, never blocks!
      { taskId: "T10", n: 3, kind: "check", company: "claude", model: "claude-opus-5-5", outcome: "upheld", blocking: false, outOfScope: true, why: "outside brief" },
      { taskId: "T11", n: 3, kind: "check", company: "claude", model: "claude-opus-5-5", outcome: "upheld", blocking: false, outOfScope: true, duplicateOf: "T10#3", why: "same outside brief" },
    ],
    { connectedCompanies: 3 },
  );
  expect(forWriter(merged)).toEqual([]);
  expect(merged.some((m) => m.counts)).toBe(false);
  expect(merged.map((m) => [m.id, m.bucket, m.why, m.duplicateIds])).toEqual([
    ["T10#1", "followup", "unproven", ["T11#1"]],
    ["T10#2", "note", "non_blocking", ["T11#2"]],
    ["T10#3", "followup", "out_of_scope", ["T11#3"]],
  ]);
});

test("two-company workspace where both companies raise unproved blockers plans two cross-company checkers so every upheld blocker reaches the writer", async () => {
  const mkModel = (id: string, company: "claude" | "google", name: string): AiModel => ({
    id,
    company,
    name,
    efforts: ["high"],
    defaultEffort: "high",
  });
  const models = [mkModel("claude-opus-5-5", "claude", "Opus 5.5"), mkModel("gemini-4-neon", "google", "Gemini 4 Neon")];

  // Pure planChecks check: Claude's finding goes to Google; Google's two findings go to Claude.
  const pending = needsProof(
    mergeCouncil(
      [
        { taskId: "T1", lane: "claude", company: "claude", model: "claude-opus-5-5", findings: [f("src/auth/a.ts", 1, "Claude finding")] },
        {
          taskId: "T2",
          lane: "google",
          company: "google",
          model: "gemini-4-neon",
          findings: [f("src/auth/b.ts", 10, "Google finding one"), f("src/auth/c.ts", 20, "Google finding two")],
        },
      ],
      [],
      { connectedCompanies: 2 },
    ),
  );
  const batches = planChecks(pending, chosenMembers(picksOf(models)));
  expect(batches.length).toBe(2);
  expect(batches.map((b) => [b.kind, b.member.company, b.items.map((i) => `${i.id}=${i.checkId}`)])).toEqual([
    ["check", "google", ["T1#1=F1"]],
    ["check", "claude", ["T2#1=F1", "T2#2=F2"]],
  ]);

  // End-to-end: both checkers uphold their cross-company blockers -> both reach the writer!
  const env = lab({ models });
  env.k.pr(33, "fleetd/T33-a", { "src/auth/login.ts": "export const login = () => true;\n" });
  const c1 = await env.k.enqueue(33);
  await env.report("T50", c1.headSha, [f("src/auth/login.ts", 1, "Claude auth bug")], { company: "claude", model: "claude-opus-5-5" });
  await env.report(
    "T51",
    c1.headSha,
    [f("src/auth/session.ts", 10, "Google session bug"), f("src/auth/csrf.ts", 20, "Google false positive")],
    { company: "google", model: "gemini-4-neon" },
  );
  expect(env.k.host.spawns.length).toBe(4);
  expect(env.k.host.spawns[2]).toMatchObject({ lane: "check", company: "google", title: "Checking 1 finding on #33" });
  expect(env.k.host.spawns[3]).toMatchObject({ lane: "check", company: "claude", title: "Checking 2 findings on #33" });

  await env.report("T52", c1.headSha, [], {
    company: "google",
    model: "gemini-4-neon",
    summary: "Confirmed Claude's finding.",
    checks: [{ id: "F1", verdict: "upheld", blocking: true, evidence: "login.ts:1 bypasses password check" }],
  });
  await env.report("T53", c1.headSha, [], {
    company: "claude",
    model: "claude-opus-5-5",
    summary: "F1 upheld, F2 refuted.",
    checks: [
      { id: "F1", verdict: "upheld", blocking: true, evidence: "session.ts:10 reuses cookie" },
      { id: "F2", verdict: "refuted", blocking: false, evidence: "CSRF middleware already runs" },
    ],
  });
  expect(env.k.host.sends.length).toBe(1);
  expect(env.k.host.sends[0]![1]).toContain("Claude auth bug");
  expect(env.k.host.sends[0]![1]).toContain("Google session bug");
  expect(env.k.host.sends[0]![1]).not.toContain("Google false positive");
});

test("a checker or breaker stopped by a usage limit never refutes its findings and retries after the reset", async () => {
  const mkModel = (id: string, company: "claude" | "google", name: string): AiModel => ({
    id,
    company,
    name,
    efforts: ["high"],
    defaultEffort: "high",
  });
  const LIMITED =
    "[invalid_request] API Error: Request rejected (429) · All credentials are cooling down (last error: rate_limit_error) (reset after 4m15s)";

  // 1. Cross-company check stopped by a usage limit -> stays unresolved, waits for reset, retries, upholds -> reaches writer!
  const two = lab({
    models: [mkModel("claude-opus-5-5", "claude", "Opus 5.5"), mkModel("gemini-4-neon", "google", "Gemini 4 Neon")],
  });
  two.k.pr(34, "fleetd/T34-a", { "src/a.ts": "export const a = 1;\n" });
  const c1 = await two.k.enqueue(34);
  await two.report(
    "T50",
    c1.headSha,
    [f("src/a.ts", 1, "Real bug must not slip past rate limit"), f("src/a.ts", 20, "Second real bug")],
    { company: "claude", model: "claude-opus-5-5" },
  );
  expect(two.k.host.spawns.length).toBe(2);
  expect(two.k.host.spawns[1]!.title).toBe("Checking 2 findings on #34");

  // Checker T51 hits a usage limit: findings MUST stay unresolved (not refuted), PR stays reviewing, no merge!
  two.k.host.tasks.set("T51", { ...two.k.host.tasks.get("T51")!, state: "failed", resultTail: LIMITED });
  await two.reviews.handle({ seq: 0, eventType: "task.failed", data: { taskId: "T51" } });
  expect(two.k.change(34).state).toBe("reviewing");
  expect(two.k.host.spawns.length).toBe(2);

  // Before the reset time (4m < 4m15s): still waiting, no retry and no refutation!
  two.k.clock.ms += 4 * 60_000;
  await two.k.train.step(REPO);
  expect(two.k.change(34).state).toBe("reviewing");
  expect(two.k.host.spawns.length).toBe(2);

  // After the reset time (+30s -> 4m30s > 4m15s): a fresh checker T52 spawns for both findings!
  two.k.clock.ms += 30_000;
  await two.k.train.step(REPO);
  expect(two.k.host.spawns.length).toBe(3);
  expect(two.k.host.spawns[2]!.title).toBe("Checking 2 findings on #34");

  // T52 upholds F1 and refutes F2 -> F1 reaches the writer!
  await two.report("T52", c1.headSha, [], {
    company: "google",
    model: "gemini-4-neon",
    summary: "F1 upheld, F2 refuted.",
    checks: [
      { id: "F1", verdict: "upheld", blocking: true, evidence: "confirmed after reset" },
      { id: "F2", verdict: "refuted", blocking: false, evidence: "guarded" },
    ],
  });
  expect(two.k.host.sends.length).toBe(1);
  expect(two.k.host.sends[0]![1]).toContain("Real bug must not slip past rate limit");
  expect(two.k.host.sends[0]![1]).not.toContain("Second real bug");

  // 2. Single-company breaker proof stopped by a usage limit -> also waits and retries after reset!
  const one = lab({ models: [mkModel("claude-opus-5-5", "claude", "Opus 5.5")] });
  one.k.pr(35, "fleetd/T35-a", { "src/b.ts": "export const b = 1;\n" });
  const c2 = await one.k.enqueue(35);
  await one.report("T50", c2.headSha, [f("src/b.ts", 1, "Breaker bug")], { company: "claude", model: "claude-opus-5-5" });
  expect(one.k.host.spawns.length).toBe(2);
  expect(one.k.host.spawns[1]!.title).toBe("Proving 1 finding on #35");
  one.k.host.tasks.set("T51", { ...one.k.host.tasks.get("T51")!, state: "failed", resultTail: LIMITED });
  await one.reviews.handle({ seq: 0, eventType: "task.failed", data: { taskId: "T51" } });
  expect(one.k.change(35).state).toBe("reviewing");
  one.k.clock.ms += 4 * 60_000;
  await one.k.train.step(REPO);
  expect(one.k.host.spawns.length).toBe(2);
  one.k.clock.ms += 30_000;
  await one.k.train.step(REPO);
  expect(one.k.host.spawns.length).toBe(3);
  expect(one.k.host.spawns[2]!.title).toBe("Proving 1 finding on #35");
  await one.report("T52", c2.headSha, [], {
    company: "claude",
    model: "claude-opus-5-5",
    summary: "Reproduced after reset.",
    checks: [{ id: "F1", verdict: "upheld", blocking: true, evidence: "reproduced", repro: REPRO }],
  });
  expect(one.k.host.sends.length).toBe(1);
  expect(one.k.host.sends[0]![1]).toContain("Breaker bug");

  // 3. Hub restart after a usage-limited checker never stalls on a sliding relative reset deadline;
  //    fresh Reviews/Panel retries cleanly, and an un-notified rate-limited failure caches its reset deadline once.
  const restart = lab({
    models: [mkModel("claude-opus-5-5", "claude", "Opus 5.5"), mkModel("gemini-4-neon", "google", "Gemini 4 Neon")],
  });
  restart.k.pr(36, "fleetd/T36-a", { "src/c.ts": "export const c = 1;\n" });
  const c3 = await restart.k.enqueue(36);
  await restart.report("T50", c3.headSha, [f("src/c.ts", 1, "Restart bug")], { company: "claude", model: "claude-opus-5-5" });
  expect(restart.k.host.spawns.length).toBe(2);
  restart.k.host.tasks.set("T51", { ...restart.k.host.tasks.get("T51")!, state: "failed", resultTail: LIMITED });
  await restart.reviews.handle({ seq: 0, eventType: "task.failed", data: { taskId: "T51" } });

  // Simulate hub restart with fresh Reviews/Panel on the same DB: must retry immediately instead of stalling forever!
  withReviews(restart.k.train, restart.k.host);
  restart.k.clock.ms += 10 * 60_000;
  await restart.k.train.step(REPO);
  expect(restart.k.host.spawns.length).toBe(3);
  expect(restart.k.host.spawns[2]!.title).toBe("Checking 1 finding on #36");

  // Un-notified rate-limited failure (train.step sees it before task.failed): caches reset deadline once, retries after reset!
  restart.k.host.tasks.set("T52", { ...restart.k.host.tasks.get("T52")!, state: "failed", resultTail: LIMITED });
  await restart.k.train.step(REPO);
  expect(restart.k.host.spawns.length).toBe(3);
  restart.k.clock.ms += 4 * 60_000;
  await restart.k.train.step(REPO);
  expect(restart.k.host.spawns.length).toBe(3);
  restart.k.clock.ms += 30_000;
  await restart.k.train.step(REPO);
  expect(restart.k.host.spawns.length).toBe(4);
  expect(restart.k.host.spawns[3]!.title).toBe("Checking 1 finding on #36");
});

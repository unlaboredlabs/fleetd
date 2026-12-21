import { expect, test } from "bun:test";
import { landed } from "../src/hub/metrics/project.ts";
import { upsertMerge } from "../src/hub/metrics/store.ts";
import type { WorkspaceUsageOutput } from "../src/shared/contracts.ts";
import { refusal, testHub } from "./people-kit.ts";
import { seed } from "./usage-seed.ts";

function seeded(days: number) {
  const kit = testHub();
  const now = kit.clock.now();
  kit.hub.db.transaction((c) => seed(c, now, { days, seed: 3, queued: 2, waiting: 1 }));
  const owner = kit.device([{ role: "admin", machines: "*" }], "p_maya", "laptop");
  return { ...kit, now, owner };
}

const call = (kit: ReturnType<typeof seeded>, days: 7 | 30 | 90, tz = "UTC") => kit.call<WorkspaceUsageOutput>(kit.owner, "workspace_usage", { days, tz });

test("only the workspace's owners and admins may read it", async () => {
  const kit = seeded(5);
  const admin = kit.device([{ role: "admin", machines: "*" }], "p_tom", "tom");
  expect((await kit.call<WorkspaceUsageOutput>(admin, "workspace_usage", { days: 7, tz: "UTC" })).members.length).toBeGreaterThan(0);
  // A member's device, even one holding admin grants, and an agent's key are refused.
  const member = kit.device([{ role: "admin", machines: "*" }], "p_priya", "priya");
  expect((await refusal(kit.call(member, "workspace_usage", { days: 7, tz: "UTC" }))).code).toBe("forbidden");
  expect((await refusal(kit.call(kit.agent(), "workspace_usage", { days: 7, tz: "UTC" }))).code).toBe("forbidden");
  // An admin made a member loses it at once.
  kit.hub.db.conn.run("UPDATE people SET role = 'member' WHERE person_id = 'p_tom'");
  expect((await refusal(kit.call(admin, "workspace_usage", { days: 7, tz: "UTC" }))).code).toBe("forbidden");
});

test("workspace_usage reports per-lane Review cost across Claude, Google Antigravity and OpenAI, excluding non-review runs", async () => {
  const kit = seeded(7);
  const t = kit.now - 3_600_000;
  const addRun = (key: string, role: string, profile: string, ms: number, extra: Record<string, unknown>) =>
    kit.hub.db.conn
      .query(
        `INSERT INTO time_spans (src, src_key, kind, cat, start_ms, end_ms, excl_ms, lane, role, profile, status, extra)
         VALUES ('n:devbox', ?, 1, 0, ?, ?, 0, 'thread:devbox/s', ?, ?, 0, ?)`,
      )
      .run(key, t, t + ms, role, profile, JSON.stringify(extra));

  // Claude review run with runner-reported costUsd.
  addRun("rev-claude-1", "reviewer", "high", 90_000, {
    model: "claude-opus-5-5",
    inputTokens: 10_000,
    cacheReadTokens: 40_000,
    cacheWriteTokens: 2_000,
    runOutputTokens: 1_500,
    costUsd: 0.145,
  });
  // Google Antigravity review run with token-estimated cost (uncached inputTokens separate from cacheReadTokens).
  addRun("rev-google-1", "reviewer", "auto:gemini-4-neon:high", 60_000, {
    model: "gemini-4-neon",
    inputTokens: 20_000,
    cacheReadTokens: 40_000,
    cacheWriteTokens: 0,
    runOutputTokens: 3_000,
  });
  // OpenAI codex review run with token-estimated cost (inputTokens includes cached tokens — must not double-charge!).
  addRun("rev-openai-1", "reviewer", "auto:gpt-6.2-sol:high", 45_000, {
    model: "gpt-6.2-sol",
    inputTokens: 60_000,
    cacheReadTokens: 50_000,
    cacheWriteTokens: 10_000,
    runOutputTokens: 1_000,
  });
  // Non-reviewer run must never show up under Review.
  addRun("impl-1", "implementer", "high", 120_000, {
    model: "claude-opus-5-5",
    inputTokens: 50_000,
    runOutputTokens: 5_000,
    costUsd: 1.5,
  });

  const out = await call(kit, 7);
  expect(out.review).toBeDefined();
  expect(out.review!.runs).toBe(3);
  expect(out.review!.agentMs).toBe(195_000);
  expect(out.review!.estimated).toBe(true);
  expect(out.review!.lanes).toEqual([
    {
      agentMs: 90_000,
      company: "claude",
      companyName: "Claude",
      costUsd: 0.145,
      inputTokens: 52_000,
      model: "claude-opus-5-5",
      modelName: "Opus 5.5",
      outputTokens: 1_500,
      runs: 1,
    },
    {
      agentMs: 60_000,
      company: "google",
      companyName: "Google Antigravity",
      costUsd: 0.105,
      estimated: true,
      inputTokens: 60_000,
      model: "gemini-4-neon",
      modelName: "Gemini 4 Neon",
      outputTokens: 3_000,
      runs: 1,
    },
    {
      agentMs: 45_000,
      company: "openai",
      companyName: "OpenAI",
      costUsd: 0.0525,
      estimated: true,
      inputTokens: 60_000,
      model: "gpt-6.2-sol",
      modelName: "GPT-6.2 Sol",
      outputTokens: 1_000,
      runs: 1,
    },
  ]);
  expect(out.review!.costUsd).toBe(0.3025);
  kit.hub.db.conn.query("UPDATE time_spans SET extra = json_set(extra, '$.costUsd', 0.245) WHERE src_key = 'rev-claude-1'").run();
  expect((await call(kit, 7)).review!.costUsd).toBe(0.4025);
});

test("workspace_usage cache invalidates when a merge is reclassified in place", async () => {
  const { hub, clock, call: rpc, device } = testHub();
  const admin = device([{ role: "admin", machines: "*" }]);
  const merged = async (days: 7 | 30) => (await rpc<WorkspaceUsageOutput>(admin, "workspace_usage", { days, tz: "UTC" })).total.merged;
  const put = (def: string | undefined) => {
    const row = landed(hub.db, false, { repo: "a/b", prNumber: 1, head: "fleetd/example", base: "feature" }, clock.now() - 5_000, ["m", "p"], def);
    expect(row).toBeDefined();
    upsertMerge(hub.db.conn, row!);
  };
  put(undefined);
  expect(await merged(7)).toBe(1);
  put("main");
  expect(await merged(7)).toBe(0);
  expect(await merged(30)).toBe(0);
});

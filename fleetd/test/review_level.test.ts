// A bot's Review setting: its level (standard, auto, thorough) and the model of its panel's second opinion
// (hub/reviews/second.ts); the migrations (a picked profile becomes its model); the migration that keeps every bot a workspace has on Standard while a new one gets Auto;
// and project_settings_set: a person sets any level and picks the second opinion, a lead only a deeper level.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { reviewLevelOf, reviewSecondOf } from "../src/hub/project_lead/store.ts";
import { NO_SECOND, secondOpinion } from "../src/hub/reviews/second.ts";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { listModels } from "../src/shared/ai_models.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { migrate } from "../src/hub/store/migrations.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import type { ProjectSettingsSetOutput } from "../src/shared/contracts.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

test("the migration keeps every bot a workspace has on Standard; a bot made after it gets Auto", () => {
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith("_review_level"));
  expect(at).toBeGreaterThan(0);
  const conn = new Database(":memory:", { strict: true });
  migrate(conn, MIGRATIONS.slice(0, at));
  conn.run("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES ('devbox', 'shop', '', 'x', '{}'), ('devbox', 'blog', '', 'x', '{}')");
  conn.run("INSERT INTO project_settings (machine_id, project_id, chat_tags) VALUES ('devbox', 'shop', 1)");
  migrate(conn, MIGRATIONS);
  expect(reviewLevelOf(conn, { machineId: "devbox", projectId: "shop" })).toBe("standard");
  expect(reviewLevelOf(conn, { machineId: "devbox", projectId: "blog" })).toBe("standard");
  // Its row is kept (its trial switch went later: test/chat_tags_gone.test.ts).
  expect(conn.query("SELECT project_id FROM project_settings WHERE project_id = 'shop'").get()).toEqual({ project_id: "shop" });
  expect(reviewLevelOf(conn, { machineId: "devbox", projectId: "new" })).toBe("auto");
});

test("project_settings_set: a person sets any level and the second opinion; a lead only a deeper level", async () => {
  const t = testHub();
  const tools = new Registry();
  registerAll(tools);
  const call = async (input: unknown, human = true): Promise<ProjectSettingsSetOutput> => {
    const out = (await tools.call(t.hub, caller(human ? "operate" : "admin", human), "project_settings_set", input)) as {
      output?: ProjectSettingsSetOutput;
      error?: { message?: string; error?: Error };
    };
    if (out.error) throw new Error(out.error.error?.message ?? out.error.message ?? "refused");
    return out.output!;
  };
  // Made after the migration: Auto.
  expect(store(t.hub).projectGet(PROJECT)?.review).toBe("auto");
  // Claude alone connected: the second opinion runs on its strongest model, as the reviewer's own.
  const first = await call({ ...PROJECT, review: "thorough" }, false);
  expect(first.next).toContain("a breaker and a second opinion");
  expect(store(t.hub).projectGet(PROJECT)?.review).toBe("thorough");
  expect(first.settings.secondOpinion).toMatchObject({
    model: "claude-opus-5-5",
    modelName: "Opus 5.5",
    picked: false,
    line: "Picked automatically: Opus 5.5, the strongest on Claude, as no other company has one connected.",
  });
  expect(first.settings.secondOpinionModels?.map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-fable-5-1", "claude-sonnet-5-5", "claude-haiku-5-5"]);
  // An older app still picks among profiles: those on a model it may pick.
  expect(first.settings.secondOpinionChoices).toEqual(["high", "medium"]);
  await expect(call({ ...PROJECT, review: "standard" }, false)).rejects.toThrow("Only a person makes a bot's review lighter");
  await call({ ...PROJECT, review: "standard" });
  expect(reviewLevelOf(t.hub.db.conn, PROJECT)).toBe("standard");
  // Back to auto is kept as none.
  await call({ ...PROJECT, review: "auto" });
  expect(t.hub.db.conn.query("SELECT review_level FROM project_settings WHERE project_id = ?1").get(PROJECT.projectId)).toEqual({ review_level: null });

  // Google and OpenAI connected: another company's strongest, Google's first.
  const keys = new ClaudeAccountStore(t.hub.db);
  keys.putGeminiKey({ sealedOn: [] } as never);
  keys.putOpenaiKey({ sealedOn: [] } as never);
  const read = await call({ ...PROJECT, review: "auto" });
  expect(read.settings.secondOpinion).toMatchObject({
    model: "gemini-4-neon",
    picked: false,
    line: "Picked automatically: Gemini 4 Neon, the strongest on Google, as the reviewer runs on Claude.",
  });
  // Every model, whatever its company: another company's first, strongest first, then the reviewer's own.
  expect(read.settings.secondOpinionModels?.map((m) => m.id).slice(0, 3)).toEqual(["gemini-4-neon", "gpt-6.2-sol", "gemini-4-argon"]);
  expect(read.settings.secondOpinionModels?.at(-1)?.id).toBe("claude-haiku-5-5");
  const sol = { model: "gpt-6.2-sol", reasoning: "high" };
  await expect(call({ ...PROJECT, reviewSecondOpinionModel: sol }, false)).rejects.toThrow("Only a person picks");
  await expect(call({ ...PROJECT, reviewSecondOpinionModel: { model: "claude-opus-5-5", fast: true, reasoning: "high" } })).rejects.toThrow(
    "Opus 5.5 Fast can't give a second opinion: fast modes give none.",
  );
  await expect(call({ ...PROJECT, reviewSecondOpinion: "nope" })).rejects.toThrow("can't give a second opinion");
  // A pick on any company is the one the train's panel runs its second opinion on, on a profile of its model and level.
  const host = new HubHost(t.hub);
  const picked = await call({ ...PROJECT, reviewSecondOpinionModel: sol });
  expect(picked.settings.secondOpinion).toMatchObject({ ...sol, modelName: "GPT-6.2 Sol", picked: true, line: "Your pick." });
  const on = profiles(t.hub).byName(host.secondOpinion(PROJECT).profile!);
  expect([on?.model, on?.effort]).toEqual(["gpt-6.2-sol", "high"]);
  // An older app picks a profile: its model and level.
  const old = await call({ ...PROJECT, reviewSecondOpinion: "medium" });
  expect(old.settings.secondOpinion).toMatchObject({ model: "claude-opus-5-5", reasoning: "medium", picked: true, profile: "medium" });
  expect(host.secondOpinion(PROJECT).profile).toBe("medium");
  const auto = await call({ ...PROJECT, reviewSecondOpinionAuto: true });
  expect(auto.settings.secondOpinion?.model).toBe("gemini-4-neon");
  expect(profiles(t.hub).byName(host.secondOpinion(PROJECT).profile!)?.model).toBe("gemini-4-neon");
});

test("a pick the workspace no longer offers falls back to fleetd's, and says so; with no model, no second opinion", () => {
  const reviewer = { model: "claude-opus-5-5", fast: false, effort: "high" } as const;
  const models = listModels(["claude", "google"], new Map());
  const gone = secondOpinion(models, reviewer, { model: "gpt-6.2-sol", reasoning: "high" });
  expect(gone).toMatchObject({ model: "gemini-4-neon", picked: false });
  expect(gone.line).toBe("Your pick GPT-6.2 Sol can't be used now, so fleetd picked Gemini 4 Neon, the strongest on Google, as the reviewer runs on Claude.");
  expect(secondOpinion([], reviewer, undefined)).toEqual({ picked: false, line: NO_SECOND });
});

test("the migration makes a bot's picked second-opinion profile its model, fast mode and level", () => {
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith("_review_second_model"));
  expect(at).toBeGreaterThan(0);
  const conn = new Database(":memory:", { strict: true });
  migrate(conn, MIGRATIONS.slice(0, at));
  conn.run("INSERT INTO profiles (name, model, effort, fast, is_default, set_at, is_lead) VALUES ('sol', 'gpt-6.2-sol', 'max', 0, 0, 'x', 0), ('zip', 'claude-opus-5-5', 'low', 1, 0, 'x', 0)");
  conn.run("INSERT INTO project_settings (machine_id, project_id, review_second) VALUES ('devbox', 'shop', 'sol'), ('devbox', 'blog', 'zip'), ('devbox', 'docs', NULL)");
  migrate(conn, MIGRATIONS);
  const of = (projectId: string) => reviewSecondOf(conn, { machineId: "devbox", projectId } as never);
  expect(of("shop")).toEqual({ model: "gpt-6.2-sol", reasoning: "max" });
  expect(of("blog")).toEqual({ model: "claude-opus-5-5", fast: true, reasoning: "low" });
  expect(of("docs")).toBeUndefined();
  expect(conn.query("SELECT COUNT(*) AS n FROM project_settings WHERE review_second IS NOT NULL").get()).toEqual({ n: 0 });
});

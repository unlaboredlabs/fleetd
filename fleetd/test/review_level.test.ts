// Compatibility with older review settings and stored picks.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { reviewLevelOf, reviewSecondOf, setReviewSecond } from "../src/hub/project_lead/store.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { migrate } from "../src/hub/store/migrations.ts";
import { store } from "../src/hub/store/hub_store.ts";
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

test("review level and second opinion settings are removed; older apps sending them are ignored without erroring", async () => {
  const t = testHub();
  const tools = new Registry();
  registerAll(tools);
  const call = async (tool: string, input: unknown, human = true): Promise<any> => {
    const out = (await tools.call(t.hub, caller(human ? "operate" : "admin", human), tool, input)) as {
      output?: unknown;
      error?: { message?: string; error?: Error };
    };
    if (out.error) throw new Error(out.error.error?.message ?? out.error.message ?? "refused");
    return out.output!;
  };
  // ProjectSummary no longer exposes a per-bot review level, and project_settings_get omits second opinion fields.
  expect(store(t.hub).projectGet(PROJECT)?.review).toBeUndefined();
  const initial = await call("project_settings_get", PROJECT);
  expect(initial.settings.secondOpinion).toBeUndefined();
  expect(initial.settings.secondOpinionChoices).toBeUndefined();
  expect(initial.settings.secondOpinionModels).toBeUndefined();

  // Older apps (human or agent) sending review or reviewSecondOpinion* succeed without erroring or mutating DB.
  const a = (await call("project_settings_set", { ...PROJECT, review: "thorough" }, false)) as ProjectSettingsSetOutput;
  expect(a.next).toContain("review settings are gone");
  expect(a.settings.secondOpinion).toBeUndefined();
  expect(t.hub.db.conn.query("SELECT review_level FROM project_settings WHERE project_id = ?1").get(PROJECT.projectId)).toBeNull();

  const b = (await call("project_settings_set", { ...PROJECT, review: "standard" }, true)) as ProjectSettingsSetOutput;
  expect(b.next).toContain("review settings are gone");

  const c = (await call("project_settings_set", { ...PROJECT, reviewSecondOpinionModel: { model: "gpt-6.2-sol", reasoning: "high" } }, false)) as ProjectSettingsSetOutput;
  expect(c.next).toContain("review settings are gone");
  expect(reviewSecondOf(t.hub.db.conn, PROJECT)).toBeUndefined();

  await call("project_settings_set", { ...PROJECT, reviewSecondOpinion: "medium" }, true);
  await call("project_settings_set", { ...PROJECT, reviewSecondOpinionAuto: true }, true);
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

test("a second-opinion pick keeps its speed: Fast and Ultrafast read back as they were set", () => {
  const conn = new Database(":memory:", { strict: true });
  migrate(conn, MIGRATIONS);
  const r = { machineId: "devbox", projectId: "shop" } as never;
  for (const pick of [
    { model: "gpt-6.2-sol", reasoning: "high" },
    { model: "claude-opus-5-5", fast: true, reasoning: "low" },
    { model: "gpt-6.2-sol", ultrafast: true, reasoning: "max" },
  ] as const) {
    setReviewSecond(conn, r, pick);
    expect(reviewSecondOf(conn, r)).toEqual(pick);
  }
});

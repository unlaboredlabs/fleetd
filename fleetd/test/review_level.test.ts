// A bot's Review setting: its level (standard, auto, thorough) and the profile of its panel's second opinion
// (hub/reviews/second.ts); the migration that keeps every bot a workspace has on Standard while a new one gets Auto;
// and project_settings_set: a person sets any level and picks the second opinion, a lead only a deeper level.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { reviewLevelOf } from "../src/hub/project_lead/store.ts";
import { NO_SECOND } from "../src/hub/reviews/second.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { migrate } from "../src/hub/store/migrations.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { isoMs } from "../src/hub/store/time.ts";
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
  // With no profile on another provider, the panel runs without a second opinion and says so.
  const first = await call({ ...PROJECT, review: "thorough" }, false);
  expect(first.next).toContain("a breaker and a second opinion");
  expect(store(t.hub).projectGet(PROJECT)?.review).toBe("thorough");
  expect(first.settings.secondOpinion).toEqual({ picked: false, line: NO_SECOND });
  expect(first.settings.secondOpinionChoices).toEqual([]);
  await expect(call({ ...PROJECT, review: "standard" }, false)).rejects.toThrow("Only a person makes a bot's review lighter");
  await call({ ...PROJECT, review: "standard" });
  expect(reviewLevelOf(t.hub.db.conn, PROJECT)).toBe("standard");
  // Back to auto is kept as none.
  await call({ ...PROJECT, review: "auto" });
  expect(t.hub.db.conn.query("SELECT review_level FROM project_settings WHERE project_id = ?1").get(PROJECT.projectId)).toEqual({ review_level: null });

  const at = isoMs(t.clock.now());
  profiles(t.hub).create({ name: "neon", model: "gemini-4-neon", effort: "high", default: false }, at);
  profiles(t.hub).create({ name: "flash", model: "gemini-3.8-flash", effort: "high", default: false }, at);
  const read = await call({ ...PROJECT, review: "auto" });
  expect(read.settings.secondOpinion).toEqual({ profile: "neon", picked: false, line: "Picked automatically: the strongest coding profile on Google." });
  expect(read.settings.secondOpinionChoices).toEqual(["neon", "flash"]);
  await expect(call({ ...PROJECT, reviewSecondOpinion: "flash" }, false)).rejects.toThrow("Only a person picks");
  await expect(call({ ...PROJECT, reviewSecondOpinion: "nope" })).rejects.toThrow("can't give a second opinion");
  const picked = await call({ ...PROJECT, reviewSecondOpinion: "flash" });
  expect(picked.settings.secondOpinion).toEqual({ profile: "flash", picked: true, line: "Your pick." });
  const auto = await call({ ...PROJECT, reviewSecondOpinionAuto: true });
  expect(auto.settings.secondOpinion?.profile).toBe("neon");
});

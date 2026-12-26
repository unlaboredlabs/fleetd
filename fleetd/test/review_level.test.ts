// Compatibility with older review settings and stored picks.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { migrate } from "../src/hub/store/migrations.ts";

test("the migration keeps every bot a workspace has on Standard; a bot made after it gets Auto", () => {
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith("_review_level"));
  expect(at).toBeGreaterThan(0);
  const conn = new Database(":memory:", { strict: true });
  migrate(conn, MIGRATIONS.slice(0, at));
  conn.run("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES ('devbox', 'shop', '', 'x', '{}'), ('devbox', 'blog', '', 'x', '{}')");
  conn.run("INSERT INTO project_settings (machine_id, project_id, chat_tags) VALUES ('devbox', 'shop', 1)");
  migrate(conn, MIGRATIONS);
  expect(conn.query("SELECT project_id, review_level FROM project_settings ORDER BY project_id").all()).toEqual([
    { project_id: "blog", review_level: "standard" },
    { project_id: "shop", review_level: "standard" },
  ]);
  // Its row is kept (its trial switch went later: test/chat_tags_gone.test.ts).
  expect(conn.query("SELECT project_id FROM project_settings WHERE project_id = 'shop'").get()).toEqual({ project_id: "shop" });
  // NULL is auto.
  conn.run("INSERT INTO project_settings (machine_id, project_id) VALUES ('devbox', 'new')");
  expect(conn.query("SELECT review_level FROM project_settings WHERE project_id = 'new'").get()).toEqual({ review_level: null });
});

test("the migration makes a bot's picked second-opinion profile its model, fast mode and level", () => {
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith("_review_second_model"));
  expect(at).toBeGreaterThan(0);
  const conn = new Database(":memory:", { strict: true });
  migrate(conn, MIGRATIONS.slice(0, at));
  conn.run("INSERT INTO profiles (name, model, effort, fast, is_default, set_at, is_lead) VALUES ('sol', 'gpt-6.2-sol', 'max', 0, 0, 'x', 0), ('zip', 'claude-opus-5-5', 'low', 1, 0, 'x', 0)");
  conn.run("INSERT INTO project_settings (machine_id, project_id, review_second) VALUES ('devbox', 'shop', 'sol'), ('devbox', 'blog', 'zip'), ('devbox', 'docs', NULL)");
  migrate(conn, MIGRATIONS);
  const second = "SELECT review_second_model AS model, review_second_fast AS fast, review_second_effort AS effort FROM project_settings ORDER BY project_id";
  expect(conn.query(second).all()).toEqual([
    { model: "claude-opus-5-5", fast: 1, effort: "low" },
    { model: null, fast: 0, effort: null },
    { model: "gpt-6.2-sol", fast: 0, effort: "max" },
  ]);
  expect(conn.query("SELECT COUNT(*) AS n FROM project_settings WHERE review_second IS NOT NULL").get()).toEqual({ n: 0 });
});

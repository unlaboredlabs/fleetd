// Which profile for what (Settings › Providers, and a bot's own in its settings): the text a bot's lead picks a profile
// by, its own when it has one, else the workspace's; and the migration that folded each profile's old note into the
// workspace's text.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { migrate } from "../src/hub/store/migrations.ts";

const AT = MIGRATIONS.findIndex((m) => m.name.endsWith("_profile_guide"));

test("the old notes become the workspace's text, a line per profile, the default first, and the notes go", () => {
  expect(AT).toBeGreaterThan(0);
  const conn = new Database(":memory:", { strict: true });
  migrate(conn, MIGRATIONS.slice(0, AT));
  // The seed made high (the default) and medium, each with a note; one more with a note, one with none.
  conn.run(
    `INSERT INTO profiles (name, note, model, effort, set_at) VALUES
       ('quick', '  Small, clear fixes.  ', 'claude-haiku-5-5', 'low', '2026-12-01T00:00:00Z'),
       ('bare', '', 'claude-haiku-5-5', 'low', '2026-12-01T00:00:00Z')`,
  );
  conn.run("INSERT INTO project_settings (machine_id, project_id) VALUES ('devbox', 'app')");
  migrate(conn, MIGRATIONS);

  const guide = conn.query<{ guide: string }, []>("SELECT guide FROM profile_guide WHERE id = 1").get()?.guide;
  expect(guide?.split("\n")).toEqual([
    "high: The default: design, architecture and anything subtle. When in doubt, this one.",
    expect.stringMatching(/^medium: Only for mechanical work: /),
    "quick: Small, clear fixes.",
  ]);
  const columns = (table: string) => (conn.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  expect(columns("profiles")).not.toContain("note");
  // A bot follows the workspace's text until someone gives it its own.
  expect(columns("project_settings")).toContain("profile_guide");
  expect(conn.query<{ g: string | null }, []>("SELECT profile_guide AS g FROM project_settings").get()?.g).toBeNull();
});

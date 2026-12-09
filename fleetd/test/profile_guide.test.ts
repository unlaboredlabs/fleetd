// Which profile for what (Settings › Providers, and a bot's own in its settings): the text a bot's lead picks a profile
// by, its own when it has one, else the workspace's; and the migration that folded each profile's old note into the
// workspace's text.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import type { ProfilesListOutput } from "../src/shared/contracts.ts";
import { renderLeadStart } from "../src/hub/leads/prompt.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { prompts } from "../src/hub/prompts/store.ts";
import { migrate } from "../src/hub/store/migrations.ts";
import { key, kit, project } from "./work-kit.ts";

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

test("a bot's lead gets the bot's own text when it has one, else the workspace's", async () => {
  const k = kit();
  k.hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p-own', 'Own', 'owner', 0)");
  const own = key("admin", { human: true, person: { personId: "p-own", name: "Own" } });
  const r = { machineId: "devbox", projectId: "app" };
  project(k.hub, r);
  const s = profiles(k.hub);
  s.setAllowed(r, ["medium"]);
  const lead = () => {
    const allowed = s.list().filter((p) => s.allowed(r).includes(p.name));
    return renderLeadStart(prompts(k.hub.db).current(r), r, "app", allowed, s.guideFor(r), "", "", "", undefined).system;
  };

  // Only an owner or admin writes the workspace's.
  expect(await k.refused(key("admin"), "profiles_guide_set", { guide: "x" })).toBe("forbidden");
  await k.ok(own, "profiles_guide_set", { guide: "medium: renames and doc fixes.\nhigh: the rest.\n" });
  expect((await k.ok(key("read"), "profiles_list", {})).guide).toBe("medium: renames and doc fixes.\nhigh: the rest.");
  expect(lead()).toContain("- `high` (default)\n- `medium`\n\nWhich profile for what, in the person's words:\nmedium: renames and doc fixes.\nhigh: the rest.");

  // The bot's own replaces it, for this bot alone.
  const set = await k.ok(key("operate"), "project_settings_set", { ...r, profileGuide: "medium: everything in docs/." });
  expect(set.settings.profileGuide).toBe("medium: everything in docs/.");
  expect(lead()).toContain("Which profile for what, in the person's words:\nmedium: everything in docs/.");
  expect(lead()).not.toContain("high: the rest.");
  expect(s.guideFor({ machineId: "devbox", projectId: "other" })).toBe("medium: renames and doc fixes.\nhigh: the rest.");

  // Blank: it follows the workspace's again.
  const cleared = await k.ok(key("operate"), "project_settings_set", { ...r, profileGuide: "  " });
  expect(cleared.settings.profileGuide).toBeUndefined();
  expect(lead()).toContain("medium: renames and doc fixes.\nhigh: the rest.");

  // Neither written: the lead keeps to the default.
  await k.ok(own, "profiles_guide_set", { guide: "" });
  expect(lead()).toContain("Which profile for what: not written down, so keep to the default unless the person names another.");
});

test("apps from before it still read a note on each profile, always empty, and the one they send is ignored", async () => {
  const k = kit();
  k.hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p-own', 'Own', 'owner', 0)");
  const own = key("admin", { human: true, person: { personId: "p-own", name: "Own" } });
  const made = await k.ok(own, "profile_create", { name: "quick", model: "claude-haiku-5-5", effort: "low", note: "Small fixes." });
  expect(made.profile.note).toBe("");
  const listed = await k.ok<ProfilesListOutput>(key("read"), "profiles_list", {});
  expect(listed.profiles.map((p) => p.note)).toEqual(["", "", ""]);
  const id = made.profile.id;
  expect((await k.ok(own, "profile_update", { id, note: "Typos." })).profile.note).toBe("");
});

test("a key that reads a bot but can't change it is told so with its settings", async () => {
  const k = kit();
  const r = { machineId: "devbox", projectId: "app" };
  project(k.hub, r);
  expect((await k.ok(key("read"), "project_settings_get", r)).readOnly).toBe(true);
  expect((await k.ok(key("operate"), "project_settings_get", r)).readOnly).toBeUndefined();
});

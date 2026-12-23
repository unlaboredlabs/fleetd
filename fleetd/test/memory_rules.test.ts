import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { isIndexLine, Memory, projectTarget, userTarget, youForLead } from "../src/hub/memory/index.ts";
import { migrateRules } from "../src/hub/memory/migrate_rules.ts";
import { SHIPPED_GUIDE } from "../src/hub/projects/picks.ts";
import { projectKey, prompts } from "../src/hub/prompts/store.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { migrate } from "../src/hub/store/migrations.ts";
import { tempHome } from "./helpers.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";
import { P, tasksKit } from "./tasks-kit.ts";

function legacy(home: string, text: string, project?: typeof PROJECT) {
  const path = join(home, "prompts", ...(project ? ["projects", projectKey(project)] : []), "instructions.md");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `---\nbase: instructions@old\n---\n${text}`);
  return path;
}

test("a hub without people keeps workspace rules in the shared user core", () => {
  const { hub, home, done } = testHub();
  try {
    legacy(home, "Keep pull requests small.");
    migrateRules(hub);
    expect(Memory.of(hub).read(userTarget())).toBe("- Keep pull requests small.\n");
  } finally { done(); }
});

test("a team's first bot gets pending rules before its first lead turn", () => {
  const { hub, home, done } = testHub();
  try {
    const bot = store(hub).projectGet(PROJECT)!;
    hub.db.conn.exec(`DELETE FROM project_checkouts; DELETE FROM projects; DELETE FROM project_settings;
      INSERT INTO people (person_id, name, role, created_ms) VALUES ('owner', 'Owner', 'owner', 0), ('member', 'Member', 'member', 1)`);
    const shared = legacy(home, "Use high effort.");
    hub.db.conn.run("INSERT OR REPLACE INTO profile_guide VALUES (1, 'Use medium effort for docs.')");
    migrateRules(hub);
    expect(existsSync(shared)).toBe(true);
    store(hub).projectsUpsertMany(PROJECT.machineId, [bot]);
    expect(existsSync(shared)).toBe(false);
    const memory = Memory.of(hub);
    expect(memory.injected(PROJECT, true, youForLead(hub.db)).text).toContain("- Use high effort.\n- Use medium effort for docs.");
    expect(memory.read(userTarget("owner"))).toBe("");
  } finally { done(); }
});

test("a linked rule stays visible as an entry and can be replaced in chat", () => {
  const { hub, home, done } = testHub();
  try {
    const link = "[Always follow this policy](docs/review.md)";
    legacy(home, `- ${link}`);
    migrateRules(hub);
    const memory = Memory.of(hub);
    const entry = memory.read(userTarget());
    expect(entry).toContain(link);
    expect(isIndexLine(entry)).toBe(false);
    memory.remember(PROJECT, undefined, { scope: "user", text: "Use the new policy.", replaces: "Always follow this policy" });
    expect(memory.read(userTarget())).toBe("- Use the new policy.\n");
  } finally { done(); }
});

test("a refused source stays retriable without blocking another bot's migration", () => {
  const { hub, home, done } = testHub();
  try {
    const shared = legacy(home, "Set max_tokens: 12345678");
    const bot = legacy(home, "Run tests.", PROJECT);
    migrateRules(hub);
    expect([existsSync(shared), existsSync(bot)]).toEqual([true, false]);
    const memory = Memory.of(hub);
    expect(memory.read(userTarget())).toBe("");
    expect(memory.read(projectTarget(PROJECT))).toBe("- Run tests.\n");
    legacy(home, "Use the default token limit.");
    migrateRules(hub);
    expect(memory.read(userTarget())).toBe("- Use the default token limit.\n");
    expect(existsSync(shared)).toBe(false);
  } finally { done(); }
});

test("retired setup actions leave history without Undo and other changes stay actionable", () => {
  const conn = new Database(":memory:", { strict: true });
  try {
    migrate(conn, MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.name.endsWith("_rules_in_memory"))));
    for (const kind of ["instructions", "look"]) {
      const message = { text: "Changed setup", setupChanged: { kind } };
      conn.run("INSERT INTO chat_messages(machine_id, project_id, seq, created_ms, data) VALUES ('devbox', 'shop', ?, 0, ?)", [kind === "look" ? 2 : 1, JSON.stringify(message)]);
      conn.run("INSERT INTO events(created_ms, type, data) VALUES (0, 'chat.activity', ?), (0, 'chat.message', ?)", [
        JSON.stringify({ data: { setupKind: kind, setupId: kind, label: message.text } }), JSON.stringify({ data: { message } }),
      ]);
    }
    migrate(conn, MIGRATIONS);
    expect(conn.query("SELECT json_extract(data, '$.data.setupId') AS id, json_extract(data, '$.data.message.setupChanged.kind') AS kind FROM events ORDER BY seq").all())
      .toEqual([{ id: null, kind: null }, { id: null, kind: null }, { id: "look", kind: null }, { id: null, kind: "look" }]);
    expect(conn.query("SELECT json_extract(data, '$.text') AS text, json_extract(data, '$.setupChanged.kind') AS kind FROM chat_messages ORDER BY seq").all())
      .toEqual([{ text: "Changed setup", kind: null }, { text: "Changed setup", kind: "look" }]);
  } finally { conn.close(); }
});

test("a solo hub moves both overrides once, keeps existing entries, and can replace a rule in chat", () => {
  const { hub, home, done } = testHub();
  try {
    hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('owner', 'Owner', 'owner', 0)");
    hub.db.conn.run("INSERT OR REPLACE INTO profile_guide VALUES (1, ?)", [SHIPPED_GUIDE]);
    const memory = Memory.of(hub);
    memory.remember(PROJECT, "owner", { scope: "user", text: "Be concise." });
    memory.remember(PROJECT, undefined, { scope: "project", text: "Keep the lockfile." });
    const shared = legacy(home, "Use high effort.\r\n\r\n- Two reviewers for risky changes.");
    const long = "Keep this example: " + "字".repeat(memory.caps.index);
    const bot = legacy(home, `Use pnpm.\n${long}\n`, PROJECT);
    migrateRules(hub);
    expect([existsSync(shared), existsSync(bot)]).toEqual([false, false]);
    expect(memory.read(userTarget("owner"))).toBe("- Be concise.\n- Use high effort.\n- Two reviewers for risky changes.\n");
    expect(memory.read(projectTarget(PROJECT))).toBe(`- Keep the lockfile.\n- Use pnpm.\n- ${long}\n`);
    memory.remember(PROJECT, "owner", { scope: "user", text: "Use medium effort.", replaces: "Use high effort." });
    migrateRules(hub);
    expect(memory.read(userTarget("owner"))).toBe("- Be concise.\n- Use medium effort.\n- Two reviewers for risky changes.\n");
    expect(memory.read(projectTarget(PROJECT))).toBe(`- Keep the lockfile.\n- Use pnpm.\n- ${long}\n`);
  } finally { done(); }
});

test("team rules reach each bot, not private files, even when resuming after one copy", () => {
  const { hub, home, done } = testHub();
  try {
    const other = { machineId: "devbox", projectId: "other" };
    const db = hub.db.conn;
    db.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('owner', 'Owner', 'owner', 0), ('member', 'Member', 'member', 1)");
    db.run("INSERT INTO project_settings (machine_id, project_id, profile_guide) VALUES (?, ?, 'Use high effort.')", [other.machineId, other.projectId]);
    db.run("INSERT OR REPLACE INTO profile_guide VALUES (1, 'Use medium effort for docs.')");
    const memory = Memory.of(hub);
    memory.remember(PROJECT, undefined, { scope: "project", text: "Run tests." });
    legacy(home, "Run tests.");
    legacy(home, "Use pnpm.", PROJECT);
    migrateRules(hub);
    migrateRules(hub);
    expect(memory.read(projectTarget(PROJECT))).toBe("- Run tests.\n- Use medium effort for docs.\n- Use pnpm.\n");
    expect(memory.read(projectTarget(other))).toBe("- Run tests.\n- Use medium effort for docs.\n- Use high effort.\n");
    for (const id of ["owner", "member", undefined]) expect(memory.read(userTarget(id))).toBe("");
  } finally { done(); }
});

test("the topic hint needs a topic and only suggests tools the agent can use", () => {
  const { hub, done } = testHub();
  try {
    const memory = Memory.of(hub);
    const you = { kind: "person", person: "owner" } as const;
    memory.set(userTarget("owner"), "- Keep it short.\n");
    expect(memory.injected(PROJECT, false, you).text).not.toContain("memory_read");
    memory.set(userTarget("owner"), "- [design](design.md)\n");
    const restricted = memory.injected(PROJECT, false, you, false);
    expect(restricted.text).toContain("design — only your lead can open these topics with memory_read.");
    expect(restricted.text).not.toContain("ask_lead");
    expect(restricted.personal).toEqual({ personId: "owner", text: restricted.text, trailing: 0 });
  } finally { done(); }
});

test("only agents get topic guidance, leaving the lead's prompt and both cores intact", () => {
  const { hub, done } = testHub();
  try {
    const memory = Memory.of(hub);
    const you = { kind: "person", person: "owner" } as const;
    const user = "- Use memory_read for design.\n- [design](design.md)\n";
    const project = "- [ci](ci.md)\n- Run tests.\n";
    memory.set(userTarget("owner"), user);
    memory.set(projectTarget(PROJECT), project);
    const agent = memory.injected(PROJECT, false, you);
    expect(agent.text).toContain("- Use memory_read for design.");
    expect(agent.text).toContain("- Run tests.");
    expect(agent.text).not.toContain("(design.md)");
    expect(agent.text).not.toContain("(ci.md)");
    expect(memory.read(userTarget("owner"))).toBe(user);
    expect(memory.read(projectTarget(PROJECT))).toBe(project);

    const human = "\n\n### How the human works (user.md)\n" + user.trimEnd();
    const bot = "\n\n### This bot (MEMORY.md)\n" + project.trimEnd();
    expect(memory.injected(PROJECT, true, you)).toEqual({
      text: "## Memory\nWhat you remembered in earlier sessions, with `remember`. Open a topic with `memory_read` when its work comes up: scope user for one listed under how the human works." + human + bot,
      personal: { personId: "owner", text: human, trailing: bot.length },
    });
  } finally { done(); }
});

for (const kind of ["write", "read", "review"] as const) {
  test(`${kind} launch gets both cores once, not topic bodies, and its pin protects personal memory`, async () => {
    const home = tempHome();
    const { hub, ports, spawn } = tasksKit();
    try {
      hub.config.home = home.dir;
      hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('owner', 'Owner', 'owner', 0)");
      const memory = Memory.of(hub);
      memory.remember(P, "owner", { scope: "user", text: "Use short sentences." });
      memory.remember(P, "owner", { scope: "user", topic: "design", text: "Use blue links." });
      memory.remember(P, undefined, { scope: "project", text: "Keep tests offline." });
      memory.remember(P, undefined, { scope: "project", topic: "ci", text: "Test on devbox." });
      const task = await spawn("Check stock", kind);
      const system = ports.launches[0]?.request.systemPrompt;
      expect(system?.split("Use short sentences.")).toHaveLength(2);
      expect(system).toContain("Keep tests offline.");
      expect(system).not.toContain("Use blue links.");
      expect(system).not.toContain("Test on devbox.");
      const guidance = "only your lead can open these topics with memory_read. Use ask_lead if you need one.";
      expect(system).toContain(`design, ci — ${guidance}`);
      const pins = prompts(hub.db);
      const owner = pins.session(P.machineId, task.threadRef!.threadId, "owner")!.text;
      const other = pins.session(P.machineId, task.threadRef!.threadId, "other")!.text;
      expect(owner).toContain("Use short sentences.");
      expect(owner).toContain(`design, ci — ${guidance}`);
      expect(other).not.toContain("Use short sentences.");
      expect(other).not.toContain("design, ");
      expect(other).toContain(`ci — ${guidance}`);
    } finally { hub.db.close(); home.done(); }
  });
}

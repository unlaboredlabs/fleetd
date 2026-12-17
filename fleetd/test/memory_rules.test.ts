import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Memory, projectTarget, userTarget } from "../src/hub/memory/index.ts";
import { migrateRules } from "../src/hub/memory/migrate_rules.ts";
import { SHIPPED_GUIDE } from "../src/hub/projects/picks.ts";
import { projectKey, prompts } from "../src/hub/prompts/store.ts";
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
      const task = await spawn("Check stock", kind);
      const system = ports.launches[0]?.request.systemPrompt;
      expect(system?.split("Use short sentences.")).toHaveLength(2);
      expect(system).toContain("Keep tests offline.");
      expect(system).not.toContain("Use blue links.");
      const pins = prompts(hub.db);
      expect(pins.session(P.machineId, task.threadRef!.threadId, "owner")?.text).toContain("Use short sentences.");
      expect(pins.session(P.machineId, task.threadRef!.threadId, "other")?.text).not.toContain("Use short sentences.");
    } finally { hub.db.close(); home.done(); }
  });
}

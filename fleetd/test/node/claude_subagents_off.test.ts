// Claude Code's own subagents are off for every fleetd session, whatever its role: every helper is a fleetd agent.
// (Antigravity refuses its own through ACP; Codex disables delegation before opening a thread.)
import { expect, test } from "bun:test";
import { args, roleDisallowed, spawnEnv, type SessionSpec } from "../../src/node/runner/claude_spec.ts";
import type { SessionRole } from "../../src/node/sessions/types.ts";

const spec = (role: SessionRole): SessionSpec => ({
  sessionId: "s1",
  resume: false,
  mustResume: false,
  cwd: "/devbox/w",
  addDirs: [],
  model: "claude-opus-5-5",
  effort: "high",
  runtimeMode: "full-access",
  allowedTools: [],
  allowedOnly: false,
  disallowedTools: roleDisallowed(role),
  strictMcp: false,
  pluginDirs: [],
  env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1", CLAUDE_CODE_COORDINATOR_MODE: "1" },
  isolated: false,
});

test("every role's claude starts with Task, Agent and the rest of its agent tools refused, and its agent switches off", () => {
  for (const role of ["plain", "worker", "assistant", "lead"] as const) {
    const a = args(spec(role));
    const refused = a.slice(a.indexOf("--disallowedTools") + 1);
    expect(refused.includes("Monitor")).toBe(role === "worker");
    for (const tool of ["Task", "Agent", "Workflow", "TeamCreate", "SendMessage"]) expect(refused).toContain(tool);
    const env = spawnEnv(spec(role), "m");
    expect(env.CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS).toBe("1");
    expect(env.CLAUDE_CODE_DISABLE_WORKFLOWS).toBe("1");
    // A machine's own switch for agent teams or coordinator mode never reaches it.
    expect(env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS).toBeUndefined();
    expect(env.CLAUDE_CODE_COORDINATOR_MODE).toBeUndefined();
  }
});

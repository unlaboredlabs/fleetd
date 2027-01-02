// A Claude agent whose command one of fleetd's Bash rules refuses reads which rule it was. claude's own refusal names
// nothing ("Permission to use Bash with command … has been denied."), so the reason comes from a PreToolUse hook of the
// settings fleetd passes, run here as claude runs it, with the real `fleetd refused-hook`.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import { hookCommand, note } from "../../src/node/runner/claude/refused.ts";
import { ALWAYS_DISALLOWED, roleDisallowed } from "../../src/node/runner/claude_spec.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { hubCalls, until } from "./session-kit.ts";

const home = tempHome();
afterAll(home.done);

/** What hook commands print for a Bash call, each started as claude starts it: the event on stdin, exit 0. */
async function said(commands: string[], command: string) {
  const out: Record<string, unknown>[] = [];
  for (const hook of commands) {
    // In claude's order, under a folder whose name holds a rule's word.
    const event = { session_id: "s", transcript_path: "/home/dev/.claude/projects/x.jsonl", cwd: "/w", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } };
    const proc = Bun.spawn(["/bin/sh", "-c", hook], { cwd: home.dir, stdin: new Blob([JSON.stringify(event)]), stdout: "pipe", stderr: "ignore" });
    const text = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    if (text.trim()) out.push(JSON.parse(text).hookSpecificOutput);
  }
  return out;
}

test("an agent whose commit is refused for the `git config` read chained after it is told the rule, and the hook decides nothing", async () => {
  const nodeHome = join(home.dir, "node");
  const repo = join(home.dir, "repo");
  mkdirSync(repo);
  // The node's fleetd: the real one for the hook, the fake session host for the session.
  const fleetd = join(home.dir, "fleetd.sh");
  writeFileSync(fleetd, `#!/bin/sh\n[ "$1" = refused-hook ] && exec "${process.execPath}" "${join(import.meta.dir, "../../src/main.ts")}" "$@"\nexec "${join(import.meta.dir, "fake-host.sh")}" "$@"\n`, { mode: 0o755 });
  const service = await SessionService.start({
    home: nodeHome, claudeEnv: join(home.dir, "claude.env"), claudeBin: "/bin/true", fleetd: [fleetd], boxKey: loadOrCreateBoxKey(nodeHome),
    baseEnv: { HOME: home.dir, PATH: process.env.PATH ?? "/usr/bin:/bin", BUN_BIN: process.execPath },
  });
  try {
    const { ok } = hubCalls(() => service);
    await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
    await ok("launch", { sessionId: "s1", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1", role: "worker" });
    await until("the agent's first turn", () => service.store.session("s1")?.summary.latestRun?.status === "completed", 5000);
    const settings = JSON.parse(readFileSync(join(nodeHome, "sessions", "s1", "settings.json"), "utf8")) as { hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] } };
    const hooks = settings.hooks.PreToolUse.filter((g) => g.matcher === "*" || g.matcher === "Bash").flatMap((g) => g.hooks.map((h) => h.command));
    const notes = await said(hooks, "git commit -q -F - <<'EOF' 2>&1 | tail -20\nKeep it's result\nEOF\ngit status --short; ls .husky 2>/dev/null; git config core.hooksPath; date");
    expect(notes).toHaveLength(1);
    // No `permissionDecision`: the rule refuses, the hook only says so.
    expect(Object.keys(notes[0]!).sort()).toEqual(["additionalContext", "hookEventName"]);
    const text = notes[0]!.additionalContext as string;
    expect(text).toContain("the likely cause is a fixed rule of fleetd's: `Bash(git *core.hooksPath*)` (");
    expect(text).toContain("pre-push check");
    expect(text).toContain("A chained command is refused whole: none of its parts ran, and the other parts can be run on their own.");
    expect(await said(hooks, "git commit -qm x && git push")).toEqual([]);
  } finally {
    await service.stopAll();
  }
}, 20_000);

test("every Bash rule of every role has its note", () => {
  for (const role of ["worker", "lead", "assistant", "plain"] as const) {
    for (const rule of [...ALWAYS_DISALLOWED, ...roleDisallowed(role)].filter((r) => r.startsWith("Bash("))) {
      const command = rule.slice(5, -1).replaceAll("*", "x");
      expect({ rule, note: note(command, role) !== undefined }).toEqual({ rule, note: true });
      // The hook's first look, in sh, lets the command through to fleetd.
      const seen = Bun.spawnSync(["/bin/sh", "-c", hookCommand(["echo", "asked"], role)], { stdin: Buffer.from(JSON.stringify({ tool_input: { command } })) });
      expect({ rule, seen: seen.stdout.toString() }).toEqual({ rule, seen: `asked refused-hook ${role}\n` });
    }
  }
});

test("the note finds a rule's words in any shell form", () => {
  for (const command of [
    'echo "hooks: $(git config core.hooksPath)"',
    "env -iS 'git log --grep=core.hooksPath'",
    `env --split-string="'git' log --grep=core.hooksPath"`,
    "/usr/bin/git\tconfig core.hooksPath",
    "function f { git log --grep=core.hooksPath; }",
    "git commit -qF - <<'EOF'\ncore.hooksPath\nEOF",
  ]) {
    expect({ command, note: note(command, "worker") }).toEqual({ command, note: expect.stringContaining("`Bash(git *core.hooksPath*)`") });
  }
  for (const command of ["cd x && claude", "bin/claude --version", '"$HOME/.local/bin/claude" -p hi']) {
    expect({ command, note: note(command, "lead") }).toEqual({ command, note: expect.stringContaining("`Bash(claude *)`") });
  }
});

test("a command a person or another rule may have refused gets a likely cause, never a denial that they did", () => {
  for (const [command, role, rule] of [
    ["env -i echo ok; echo 'claude --version'", "lead", "`Bash(env *claude -*)`"],
    ["git add README.md; grep core.hooksPath README.md", "worker", "`Bash(git *core.hooksPath*)`"],
  ] as const) {
    const text = note(command, role)!;
    expect(text).toStartWith("If this command was denied and the denial gives no reason, the likely cause is");
    expect(text).toContain(rule);
    expect(text).toEndWith("If a person or another rule gave a reason, or the command ran, ignore this.");
    expect(text).not.toMatch(/no person|no approval|refused it/);
  }
});

test("the note names every rule a command matches, each reason once", () => {
  const text = note("git push --no-verify; git config core.hooksPath; claude", "worker")!;
  expect(text).toContain("`Bash(git push *--no-verify*)`, `Bash(git *core.hooksPath*)` (");
  expect(text).toContain("`Bash(claude *)`");
  expect(text.split("pre-push check passed")).toHaveLength(2);
});

test("a command no rule refuses gets no note, and one that names no rule's word starts no fleetd", async () => {
  for (const command of ["git commit -qm x && git push", "grep core.hooksPath README.md", "ls ~/.claude", "cat src/claude.ts"]) {
    expect({ command, note: note(command, "worker") }).toEqual({ command, note: undefined });
  }
  // The rule against skipping the pre-push check is a task agent's alone.
  expect(note("git config core.hooksPath", "lead")).toBeUndefined();
  expect(await said([hookCommand(["echo", '{"hookSpecificOutput":{}}'], "worker")], "git status")).toEqual([]);
  // A fleetd that can't start leaves the call as it was.
  expect(await said([hookCommand([join(home.dir, "none")], "worker")], "git config core.hooksPath")).toEqual([]);
});

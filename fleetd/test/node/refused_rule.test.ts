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
    expect(text).toContain("fleetd's fixed rule `Bash(git *core.hooksPath*)` refused it: no person and no approval check did");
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

test("the note finds a rule's command where claude does: in a substitution, after a wrapper, an assignment or a shell word", () => {
  for (const command of [
    'cat .fleetd/pre-push.json; echo "hooks: $(git config core.hooksPath)"',
    "nice -n 15 git push --no-verify",
    "timeout -s INT 90 git push -q --no-verify origin HEAD",
    "GIT_TRACE=1 git -c core.hooksPath=/dev/null push",
    "for d in a b; do git -C $d config core.hookspath; done",
    "cd x && claude",
  ]) {
    expect({ command, note: note(command, "worker") !== undefined }).toEqual({ command, note: true });
  }
});

test("the note finds a rule's command by a path, in quotes, after a tab, behind any wrapper, after xargs and in a case branch", () => {
  for (const command of [
    "node_modules/.bin/claude --version",
    '"$HOME/.local/bin/claude" --version',
    "/usr/bin/git config core.hooksPath",
    "git\tconfig core.hooksPath",
    'git config "core.hooksPath"',
    "setsid git push --no-verify",
    "sudo -u bob /usr/bin/git config core.hooksPath",
    "flock -w 5 /tmp/l git push --no-verify",
    "echo x | xargs git config core.hooksPath",
    "case x in y) git config core.hooksPath;; esac",
    "git commit -qm 'it''s; done' 2>&1 && git config core.hooksPath",
  ]) {
    expect({ command, note: note(command, "worker") !== undefined }).toEqual({ command, note: true });
  }
});

test("the note covers a chain claude compares whole", () => {
  for (const command of [
    "git status --short; for f in README.md; do echo ${f%.md}; done; grep -c core.hooksPath README.md",
    "git status --short; case a in a) echo core.hooksPath;; esac",
    "git status --short; a=(1 2); grep -c core.hooksPath README.md",
    "git status --short; f() { echo core.hooksPath; }; f",
    "git status --short; x=a; echo ${x//a/b} core.hooksPath",
    "git status --short; echo `echo b`; grep -c core.hooksPath README.md",
    "git status --short; cat <(echo core.hooksPath)",
    "# The hooks\nGIT_TRACE=1 nice -n 5 git log $(date +%s); a=(1 2); grep -c core.hooksPath README.md",
    "git add x; for f in a; do cat > ${f%.md} <<'EOF'\ncore.hooksPath\nEOF\ndone",
    `git commit -qF - <<'EOF'\n${"x".repeat(10_000)}\ncore.hooksPath\nEOF`,
  ]) {
    expect({ command, note: note(command, "worker") !== undefined }).toEqual({ command, note: true });
  }
});

test("the note finds a substitution in an unquoted heredoc and a here-string's text", () => {
  for (const command of [
    "cat <<EOF\n$(git config core.hooksPath)\nEOF",
    "cat <<-EOF\n\tIt's \"`git config core.hooksPath`\"\n\tEOF",
    "git status --short <<< core.hooksPath",
    'git hash-object --stdin <<< "core.hooksPath"',
  ]) {
    expect({ command, note: note(command, "worker") !== undefined }).toEqual({ command, note: true });
  }
  for (const command of ["cat <<'EOF'\n$(git config core.hooksPath)\nEOF", "git status --short <<EOF\ncore.hooksPath $(echo hi)\nEOF", 'cat <<< "claude example"']) {
    expect({ command, note: note(command, "worker") }).toEqual({ command, note: undefined });
  }
});

test("a wrapper's options are read by what each takes: a value, a command, or nothing", () => {
  for (const command of ['env -i echo "claude example"', 'sudo -n echo "claude example"', 'env -u claude echo "x"', "stdbuf -oL echo 'claude x'"]) {
    expect({ command, note: note(command, "worker") }).toEqual({ command, note: undefined });
    expect(note(`git log --grep=core.hooksPath; ${command}`, "worker")).toContain("fleetd's fixed rule `Bash(git *core.hooksPath*)` refused it");
  }
  for (const command of [
    'env --split-string="git log --grep=core.hooksPath"',
    'env -S"git log --grep=core.hooksPath"',
    'env -i -S "git log --grep=core.hooksPath"',
    "env - A=b git config core.hooksPath",
    "sudo -nu bob git config core.hooksPath",
    "taskset -c 0,1 nice -5 git config core.hooksPath",
    "taskset 0x3 git config core.hooksPath",
    "flock /tmp/l -c 'git push --no-verify'",
    "script -q -c 'git push --no-verify' /dev/null",
    "timeout -k 5 -- 90s git push --no-verify",
  ]) {
    expect({ command, note: note(command, "worker") !== undefined }).toEqual({ command, note: true });
  }
});

test("quoted text, a comment and a heredoc's lines are no command: the note names the rule that refused, or none", () => {
  const refused = note('git config core.hooksPath; echo "example; git push --no-verify"', "worker");
  expect(refused).toContain("fleetd's fixed rule `Bash(git *core.hooksPath*)` refused it");
  for (const command of [
    'echo "example; git config core.hooksPath"',
    "echo 'example; git config core.hooksPath'",
    "echo example\\; git config core.hooksPath",
    "setsid echo git config core.hooksPath",
    "command -v claude",
    "BIN=/opt/claude bun test",
    "ls # ; git config core.hooksPath",
    "git commit -qF - <<'EOF'\nIt's read by\ngit config core.hooksPath\nEOF\ngit status",
    "cat <<EOF\r\nx\r\ngit config core.hooksPath\r\nEOF\r\n",
  ]) {
    expect({ command, note: note(command, "worker") }).toEqual({ command, note: undefined });
  }
});

test("a command no rule refuses gets no note, and one that names no rule's word starts no fleetd", async () => {
  for (const command of ["git commit -qm x && git push", "grep -rn claude src", "grep core.hooksPath README.md", "ls ~/.claude"]) {
    expect({ command, note: note(command, "worker") }).toEqual({ command, note: undefined });
  }
  // The rule against skipping the pre-push check is a task agent's alone.
  expect(note("git config core.hooksPath", "lead")).toBeUndefined();
  expect(await said([hookCommand(["echo", '{"hookSpecificOutput":{}}'], "worker")], "git status")).toEqual([]);
  // A fleetd that can't start leaves the call as it was.
  expect(await said([hookCommand([join(home.dir, "none")], "worker")], "git config core.hooksPath")).toEqual([]);
});

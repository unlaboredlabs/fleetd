import { expect, test } from "bun:test";
import { commandPlace } from "../src/shared/managed/placement.ts";

const programs = new Set("cd pwd echo cat head tail wc ls sed awk grep rg find sleep [ read git gh curl jq bun node python python3 bash command env timeout xargs".split(" "));
const none = new Set<string>();

test("the entire command fits, including waits and scripts supplied as text", () => {
  for (const command of [
    "grep -r pattern lib | head -10", "git status -s; git diff --stat", "ls > list; cat list 2>/dev/null",
    "bun -e 'console.log(42)'", "python3 - <<'PY'\nprint('hello')\nPY\nls", "python -c 'print(3)'",
    "for x in red blue; do echo $x; done", "N=2 node -e 'process.exit(0)'", "timeout 5 rg apple",
    "echo $(git rev-parse HEAD)", "find . -name '*.md' | xargs -n 2 wc -w", "cat <<END > build.sh\nbun test\nEND",
    "git commit -m 'fix bun test; update docs'", "if [ -f README ]; then cat README; else echo missing; fi",
    "sleep 3 && echo ready", "command -v bun", "echo ok # docker build", "while read item; do echo $item; done < list",
    "sed -n '2,9p' notes | awk '{print $2}'", "(cd docs && ls)", "{ pwd; } 2>&1", "bun --version",
    "gh run watch 123", "until curl -sf https://example.com | jq .ready; do sleep 2; done",
  ]) expect(commandPlace(command, programs, none, false), command).toBe("box");
});

test("one missing name, script file or uncertainty sends the whole command to the computer", () => {
  for (const command of [
    "cd app && bun test unit.ts 2>&1 | tail", "python3 build.py", "./check.sh", "for x in red blue; do bun x $x; done",
    "timeout 60 bun run lint", 'echo "$(npm test)"', "find . -exec tsc {} +", "cat <<END > build.sh\nbun test\nEND\nbash build.sh",
    "docker ps", "$TOOL check", "list() { ls; }; list", "make", "bun install", "bun run dev", "node script.js", "bun file.ts",
    "echo 'unclosed", "echo \"unfinished", "", "ls && env DEBUG=1 npm ci", "echo $(bun test)", "ls | xargs npm",
    "cat <<EOF\n$(make)\nEOF", "cat <<EOF\ncontent", "ls; git $ACTION", "echo ok & npm run build", "$(echo make)", "cat <<EOF; bun run x\nEOF",
  ]) expect(commandPlace(command, programs, none, false), command).toBe("computer");
});

test("only the relevant git hook matters, even with git options or earlier commands", () => {
  for (const action of ["commit", "push", "merge"]) {
    const command = `git status && git -C repo --no-pager ${action} | tail`;
    const hooks = new Set([action]);
    expect(commandPlace(command, programs, hooks, false)).toBe("computer");
    expect(commandPlace(command, programs, none, false)).toBe("box");
    expect(commandPlace("git log --grep=push", programs, hooks, false)).toBe("box");
  }
});

test("the inventory and ownership belong to the caller", () => {
  expect(commandPlace("ls", none, none, false)).toBe("computer");
  expect(commandPlace("ls", programs, none, true)).toBe("computer");
  expect(commandPlace("gh run watch 123", programs, none, true)).toBe("computer");
});

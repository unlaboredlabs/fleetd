import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionLauncher } from "../src/node/browser/agent_browser_policy.ts";
import { tempHome } from "./helpers.ts";

const condition = '!!document.querySelector("div.cell") && (!document.querySelector("div.cell.running") || !!document.querySelector("iframe[src*=bframe]"))';
const wedge = "✗ page_wedged: the active tab (http://localhost/) stopped responding; close it or switch tabs to continue";

// Exercise the actual launcher with a CLI that loses the first wait. The probe either answers or fails.
function run(args: string[], mode = "recover", defaultTimeout?: string) {
  const { dir, done } = tempHome();
  try {
    const launcher = sessionLauncher(dir);
    mkdirSync(join(dir, "session"));
    writeFileSync(launcher.path, launcher.text, { mode: launcher.mode });
    writeFileSync(join(dir, "agent-browser"), `#!/bin/sh
echo "$*" >> calls
if [ "$2" = "--url" ]; then [ "$MODE" != hung ]; exit; fi
if [ "$MODE" = error ]; then echo "denied by policy" >&2; exit 1; fi
if [ "$MODE" = json ]; then
  if [ -f twice ]; then echo '{"success":true}'; exit; fi
  if [ -f tried ]; then touch twice; fi
  touch tried
  echo '{"success":false,"code":"page_wedged"}'
  exit 1
fi
if [ -f tried ]; then echo "done"; exit; fi
touch tried
echo '${wedge}' >&2
exit 1
`, { mode: 0o755 });
    const child = Bun.spawnSync([launcher.path, ...args], {
      cwd: dir, env: { PATH: process.env.PATH, AGENT_BROWSER_ACTION_POLICY: launcher.path, AGENT_BROWSER_DEFAULT_TIMEOUT: defaultTimeout, MODE: mode },
      stdout: "pipe", stderr: "pipe", timeout: 5000,
    });
    return { code: child.exitCode, out: child.stdout.toString(), err: child.stderr.toString(), calls: readFileSync(join(dir, "calls"), "utf8").trim().split("\n") };
  } finally {
    done();
  }
}

test("a responsive page gets the remaining wait, including its original condition and state", () => {
  for (const predicate of [["--fn", condition], ["--fn", 'document.querySelector("#done") !== null'], ["div.cell:not(.running),iframe[src*=bframe]", "--state", "attached"], ["--text", "all done"]]) {
    const args = ["wait", ...predicate, "--timeout", "1750000"];
    const { code, out, err, calls } = run(args);
    expect({ code, out, err }).toEqual({ code: 0, out: "done\n", err: "" });
    expect(calls).toHaveLength(3);
    expect(calls[0]).toBe(args.join(" "));
    expect(calls[1]).toMatch(/^wait --url \* --timeout \d+$/);
    expect(calls[2]!.replace(/\d+$/, "")).toBe(calls[0]!.replace(/\d+$/, ""));
    expect(Number(calls[2]!.split(" ").at(-1))).toBeLessThan(1750000);
  }
});

test("repeated wedges share the configured deadline and yield just the final JSON result", () => {
  const { code, out, calls } = run(["--json", "wait", "#done"], "json", "900000");
  expect(code).toBe(0);
  expect(JSON.parse(out)).toEqual({ success: true });
  expect(calls).toHaveLength(5);
  const remaining = calls.filter((line) => line.startsWith("--json wait #done --timeout ")).map((line) => Number(line.split(" ").at(-1)));
  expect(remaining).toHaveLength(2);
  expect(remaining[0]!).toBeLessThan(900000);
  expect(remaining[1]!).toBeLessThan(remaining[0]!);
});

test("a failed liveness check preserves page_wedged, other failures need no check", () => {
  const args = ["wait", "#done", "--timeout", "180000"];
  const hung = run(args, "hung");
  expect(hung.calls).toHaveLength(2);
  expect(hung.err).toBe(wedge + "\n");
  expect(hung.code).toBe(1);
  expect(run(args, "error")).toEqual({ code: 1, out: "", err: "denied by policy\n", calls: [args.join(" ")] });
});

test("the launcher never replays actions, downloads or arbitrary page scripts", () => {
  for (const args of [["click", "#submit"], ["wait", "--download"], ["wait", "--fn", 'document.querySelector("button").click()'], ["wait", "--fn", "form.submit()"]]) {
    const command = [...args, "--timeout", "180000"];
    expect(run(command).calls).toEqual([command.join(" ")]);
  }
});

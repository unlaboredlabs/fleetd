import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const loginTs = join(import.meta.dir, "../../src/cli/setup/claude_login.ts");
const wizardTs = join(import.meta.dir, "../../src/cli/setup/wizard.ts");
const checklistTs = join(import.meta.dir, "../../src/cli/setup/checklist.ts");

/** As Claude Code 2.1.358 does it: what is typed is echoed, and each refusal asks again. `late`: ms each way between it
 * and fleetd, as over SSH. */
function fakeClaude(dir: string, late: number): string {
  const script = join(dir, "fake-login.ts");
  writeFileSync(
    script,
    `const say = (words) => setTimeout(() => process.stdout.write(words), ${late});
    process.stdout.write("Opening browser to sign in…\\nIf the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&x=1\\nPaste code here if prompted > ");
    let got = ""; process.stdin.setRawMode?.(true);
    process.stdin.on("data", (d) => setTimeout(() => { say(d); got += d.toString().replace(/[\\x03\\x04\\x1b]/g, "");
      while (got.includes("\\r")) { const [code] = got.split("\\r"); got = got.slice(code.length + 1);
        if (code.trim() === "good-code") { say("\\nLogin successful.\\n"); setTimeout(() => process.exit(0), ${late} + 20); return; }
        say((code.trim() === "bad-code" ? "\\nInvalid code. Please make sure the full code was copied.\\n" : "\\nThat doesn't look like the full code. Copy all of it, including the # in the middle.\\n") + "Paste code here if prompted > "); } }, ${late}));`,
  );
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!/bin/sh\n[ "$1 $2" = "auth login" ] || exit 2\nexec '${process.execPath}' '${script}'\n`);
  chmodSync(bin, 0o755);
  return bin;
}

async function run(typed: string, late = 0) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-claude-login-"));
  const bin = fakeClaude(dir, late);
  writeFileSync(
    join(dir, "child.ts"),
    `const { claudeLogin } = await import(${JSON.stringify(loginTs)});
const { Ui } = await import(${JSON.stringify(wizardTs)});
const { Checklist } = await import(${JSON.stringify(checklistTs)});
console.log("RESULT " + JSON.stringify(await claudeLogin(new Ui(true), new Checklist(), [${JSON.stringify(bin)}, "auth", "login"], true)));
`,
  );
  const base = { ...process.env, NO_COLOR: "1" } as Record<string, string>;
  delete base.DISPLAY;
  delete base.WAYLAND_DISPLAY;
  delete base.BROWSER;
  const proc = Bun.spawn(["bun", join(dir, "child.ts")], { cwd: dir, stdin: new Blob([typed]), stdout: "pipe", stderr: "pipe", env: base });
  const [stdout, stderr, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { said: stderr, result: JSON.parse(/RESULT (.*)/.exec(stdout)?.[1] ?? "null"), exit };
}

/** Linux, whose screen is only DISPLAY's: macOS always has one, so a browser always opens there. */
const linux = process.platform === "linux";
const count = (text: string, part: string) => text.split(part).length - 1;

test.skipIf(!linux)("headless: the link once, and a single Enter skips, never claude's Invalid code loop", async () => {
  const ran = await run("\n");
  expect(count(ran.said, "https://claude.com/cai/oauth/authorize?code=true&x=1")).toBe(1);
  expect(ran.said).toContain("Open this link and sign in to Claude");
  expect(ran.said).not.toContain("Invalid code");
  expect(ran.result).toBe("skipped");
  expect(ran.exit).toBe(0);
}, 20_000);

const REFUSED = "That isn't Claude's full code. Copy all of it, including the # in the middle. Paste it again, or press Enter to skip.";

test.skipIf(!linux)("a wrong code can be pasted again; the right one signs in", async () => {
  const ran = await run("bad-code\ngood-code\n");
  expect(count(ran.said, REFUSED)).toBe(1);
  expect(ran.result).toBe("in");
}, 20_000);

test.skipIf(!linux)("a code copied in part, however short, is refused at once and can be pasted again", async () => {
  const ran = await run("half-code\nlo\ngood-code\n");
  expect(count(ran.said, REFUSED)).toBe(2);
  expect(ran.result).toBe("in");
}, 20_000);

test.skipIf(!linux)("a pasted text with a refusal's words in it, echoed late, is never said back, and the right code then signs in", async () => {
  const ran = await run("Invalid code. EXAMPLE_INPUT\ngood-code\n", 175);
  expect(count(ran.said, REFUSED)).toBe(1);
  expect(ran.said).not.toContain("EXAMPLE_INPUT");
  expect(ran.result).toBe("in");
}, 20_000);

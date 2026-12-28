// Prompts that take a secret, at a real terminal: what is typed or pasted never shows on the screen, and more than
// one line at once is refused in plain words, never cut at its first line.
import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ttyTs = join(import.meta.dir, "../../src/cli/tty.ts");
const setup = join(import.meta.dir, "../../src/cli/setup");
const SEVERAL_LINES = "That was several lines at once, and this takes one line. None of it was used: paste or type it again.";

/** Runs `code` in a fresh bun on a terminal of its own: its screen, what is typed at it, and what it printed as RESULT. */
function atTerminal(code: string, without: string[] = [], also: Record<string, string> = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-hidden-"));
  writeFileSync(join(dir, "child.ts"), code);
  let screen = "";
  const text = new TextDecoder();
  const env = { ...process.env, HOME: dir, NO_COLOR: "1", TERM: "xterm" } as Record<string, string>;
  for (const name of without) delete env[name];
  Object.assign(env, also);
  const child = Bun.spawn([process.execPath, join(dir, "child.ts")], {
    cwd: dir,
    env,
    terminal: { cols: 200, rows: 50, data: (_, bytes) => void (screen += text.decode(bytes, { stream: true })) },
  });
  /** Waits until `words` stand on the screen, `times` over. */
  const shows = async (words: string, times = 1) => {
    for (let i = 0; screen.split(words).length - 1 < times; i++) {
      if (i > 1000 || child.exitCode !== null) throw new Error(`"${words}" never came, ${times} time(s):\n${screen}`);
      await Bun.sleep(10);
    }
  };
  return {
    dir,
    shows,
    /** Types or pastes `keys` as they are, in one go. */
    type: (keys: string) => void child.terminal!.write(keys),
    async done() {
      const exit = await child.exited;
      await Bun.sleep(50);
      return { exit, screen, result: JSON.parse(/RESULT (.*)/.exec(screen)?.[1] ?? "null") };
    },
  };
}

const hiddenChild = `const tty = await import(${JSON.stringify(ttyTs)});
console.log("RESULT " + JSON.stringify(await tty.readHidden("Passphrase: ")));`;

test("a paste of several lines into a hidden prompt is refused in plain words, none of it used or shown, and the prompt asks again", async () => {
  const at = atTerminal(hiddenChild);
  await at.shows("Passphrase: ");
  // Longer than one read takes, so its end comes behind the first.
  at.type(`first-line-${"x".repeat(300)}\rsecond-line\rthird-line\r`);
  await at.shows(SEVERAL_LINES);
  await at.shows("Passphrase: ", 2);
  at.type("only-line\r");
  const ran = await at.done();
  expect(ran.result).toBe("only-line");
  expect(ran.exit).toBe(0);
  for (const part of ["first-line", "second-line", "third-line", "only-line"]) expect(ran.screen.replace(/RESULT .*/, "")).not.toContain(part);
});

test("a paste of one line with its line break, or two, is that line; so is one typed with a correction", async () => {
  for (const [keys, line] of [["one-line\r\n", "one-line"], ["one-line\n\n", "one-line"], ["pas\tz\u007fs phrase é\r", "pas\ts phrase é"]] as const) {
    const at = atTerminal(hiddenChild);
    await at.shows("Passphrase: ");
    at.type(keys);
    const ran = await at.done();
    expect(ran.result).toBe(line);
    expect(ran.screen).not.toContain(SEVERAL_LINES);
  }
});

test("a hidden prompt ends by itself when what it waits for is over, and the terminal shows what is typed again", async () => {
  const at = atTerminal(`const tty = await import(${JSON.stringify(ttyTs)});
const from = Date.now();
console.log("RESULT " + JSON.stringify(await tty.readHiddenUntil("Code: ", async () => Date.now() - from > 400)));
process.stderr.write("Name: ");
console.log("NAME " + (await tty.readLine()));`);
  await at.shows("Name: ");
  at.type("devbox\r");
  const ran = await at.done();
  expect(ran.result).toEqual({ ended: true });
  // Echoed as it was typed, and read.
  expect(ran.screen).toContain("Name: devbox");
  expect(ran.screen).toContain("NAME devbox");
});

test("Ctrl-C pressed while a hidden prompt asks whether its wait is over still cancels, though the answer then is that it is", async () => {
  // Each answer takes its time, as asking whether a sign-in's program has ended does.
  const at = atTerminal(`const tty = await import(${JSON.stringify(ttyTs)});
const over = async () => { await Bun.sleep(600); return true; };
console.log("RESULT " + JSON.stringify(await tty.readHiddenUntil("Code: ", over).catch((error) => (error instanceof tty.Cancelled ? "cancelled" : String(error)))));`);
  await at.shows("Code: ");
  await Bun.sleep(250);
  at.type("\u0003");
  expect((await at.done()).result).toBe("cancelled");
});

/** Claude Code's sign-in, as far as fleetd reads it: its link, then it takes the code the page shows. */
function fakeClaude(dir: string): string {
  const script = join(dir, "fake-login.ts");
  writeFileSync(
    script,
    `process.stdout.write("If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&x=1\\nPaste code here if prompted > ");
    let got = ""; process.stdin.setRawMode?.(true);
    process.stdin.on("data", (d) => { process.stdout.write(d); got += d.toString();
      if (got.includes("\\r")) { process.stdout.write(got.trim() === "good-code#state" ? "\\nLogin successful.\\n" : "\\nInvalid code.\\n"); setTimeout(() => process.exit(got.trim() === "good-code#state" ? 0 : 1), 20); } });`,
  );
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!/bin/sh\n[ "$1 $2" = "auth login" ] || exit 2\nexec '${process.execPath}' '${script}'\n`);
  chmodSync(bin, 0o755);
  return bin;
}

// Linux, whose screen is only DISPLAY's: macOS always has one, and the browser's sign-in ends the prompt there.
test.skipIf(process.platform !== "linux")("the code Claude's sign-in page shows doesn't show on the screen as it is pasted into fleetd init", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-hidden-claude-"));
  const bin = fakeClaude(dir);
  const at = atTerminal(
    `const { claudeLogin } = await import(${JSON.stringify(join(setup, "claude_login.ts"))});
const { Ui } = await import(${JSON.stringify(join(setup, "wizard.ts"))});
const { Checklist } = await import(${JSON.stringify(join(setup, "checklist.ts"))});
console.log("RESULT " + JSON.stringify(await claudeLogin(new Ui(true), new Checklist(), [${JSON.stringify(bin)}, "auth", "login"], true)));`,
    ["DISPLAY", "WAYLAND_DISPLAY", "BROWSER"],
  );
  await at.shows("Code the page shows");
  // The terminal is as the prompt set it by now.
  await Bun.sleep(150);
  at.type("good-code#state\r");
  const ran = await at.done();
  expect(ran.result).toBe("in");
  expect(ran.screen).toContain("https://claude.com/cai/oauth/authorize?code=true&x=1");
  expect(ran.screen).not.toContain("good-code");
}, 20_000);

// With a screen the sign-in's program ends by itself once the person signed in on its page, while the prompt asks it
// each moment whether it has. A code or an Enter that comes just then is no failure and no skip: the sign-in is in.
test.skipIf(process.platform !== "linux")("a code or an Enter given as Claude's sign-in finishes in the browser ends signed in, never failed or skipped", async () => {
  for (const [endsMs, afterMs, keys] of [[750, 520, "good-code#state\r"], [750, 680, "good-code#state\r"], [300, 100, "good-code#state\r"], [550, 570, "good-code#state\r"], [550, 560, "\r"]] as const) {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-hidden-claude-"));
    const bin = join(dir, "claude");
    // The page's sign-in ends it well, `endsMs` after its link was read; a code typed at it changes nothing.
    writeFileSync(bin, `#!/bin/sh\necho "If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&x=1"\nsleep ${(endsMs + 100) / 1000}\nexit 0\n`);
    chmodSync(bin, 0o755);
    const at = atTerminal(
      `const { claudeLogin } = await import(${JSON.stringify(join(setup, "claude_login.ts"))});
const { Ui } = await import(${JSON.stringify(join(setup, "wizard.ts"))});
const { Checklist } = await import(${JSON.stringify(join(setup, "checklist.ts"))});
console.log("RESULT " + JSON.stringify(await claudeLogin(new Ui(true), new Checklist(), [${JSON.stringify(bin)}, "auth", "login"], true)));`,
      ["WAYLAND_DISPLAY"],
      { DISPLAY: ":0", BROWSER: "true" },
    );
    await at.shows("Waiting for your sign-in");
    await Bun.sleep(afterMs);
    at.type(keys);
    const ran = await at.done();
    expect([endsMs, afterMs, ran.result]).toEqual([endsMs, afterMs, "in"]);
    expect(ran.screen).not.toContain("couldn't give the login its code");
    expect(ran.screen).not.toContain("good-code");
  }
}, 60_000);

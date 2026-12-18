// fleetd init's prompts as `curl -fsSL https://fleetd.sh | sh` runs them: the script is on stdin, so the installer
// hands init `</dev/tty`. On macOS Bun's stream reader asks kqueue to watch that fd, which refuses /dev/tty
// ("EINVAL: invalid argument, kqueue"), and readline threw it as an uncaught error. Linux's epoll accepts /dev/tty, so
// the first test stands in for macOS: process.stdin is a stream that fails as Bun's does there, and the answers come
// on a pipe. Prompts read with blocking reads and never touch that stream.
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sentLine } from "../../src/cli/chat.ts";
import { CONNECT_MODEL } from "../../src/hub/leads/placement.ts";

const ttyTs = join(import.meta.dir, "../../src/cli/tty.ts");
const scratch = () => mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-prompt-"));
const setup = join(import.meta.dir, "../../src/cli/setup");

test("clone without Git offers installation instead of GitHub sign-in", async () => {
  const ran = await child(
    `import { cloneRepo } from ${JSON.stringify(join(setup, "hub_wizard.ts"))};
import { Ui } from ${JSON.stringify(join(setup, "wizard.ts"))};
import { Checklist } from ${JSON.stringify(join(setup, "checklist.ts"))};
await cloneRepo(new Ui(true), new Checklist(), "octocat/Hello-World", "hello");`,
    new Blob(["2\n"]),
    { PATH: scratch() },
  );
  expect(ran.exit).toBe(0);
  expect(ran.stderr).toContain("Git isn't installed");
  expect(ran.stderr).toMatch(/Before retrying: .*\b(git|xcode-select)\b/);
  expect(ran.stderr).not.toContain("private repo");
});

test("Later exits successfully without claiming a model is connected", async () => {
  const ran = await child(
    `import { mock } from "bun:test";
import { openStep } from ${JSON.stringify(join(setup, "wizard.ts"))};
mock.module(${JSON.stringify(join(setup, "doctor.ts"))}, () => ({
  connect: async () => ({ callTool: async () => ({ body: { steps: [{ id: "claude", status: "todo" }] } }) }),
}));
process.exitCode = await openStep({ home: process.cwd() }, "claude", true);`,
    new Blob(["3\n"]),
  );
  expect(ran.stderr).toContain("Connect a model later: fleetd init --step claude");
  expect(ran.exit).toBe(0);
});

test("held chat explains what unlocks a reply and where to connect", () => {
  const line = sentLine({ leadWaiting: CONNECT_MODEL });
  expect(line).toContain("connected model to reply");
  expect(line).toContain("Settings › AI & models");
  expect(line).toContain("fleetd init --step claude");
});

test("init accepts an unlisted local checkout after rejecting a non-repo", async () => {
  const ran = await child(
    `import { pickFirstRepo } from ${JSON.stringify(join(setup, "hub_wizard.ts"))};
import { Ui } from ${JSON.stringify(join(setup, "wizard.ts"))};
import { Checklist } from ${JSON.stringify(join(setup, "checklist.ts"))};
if (Bun.spawnSync(["git", "init", "-q", "my repo"]).exitCode !== 0) throw new Error("git init failed");
console.log(await pickFirstRepo(new Ui(true), new Checklist()));`,
    new Blob(["2\n.\n2\n~/my repo/\n"]),
  );
  expect(ran.exit).toBe(0);
  expect(ran.stderr).toContain("Enter a local path");
  expect(ran.stderr).toContain("not a Git checkout");
  expect(ran.stdout.trim()).toEndWith("/my repo");
});

/** Runs `code` in a fresh bun with `stdin`; what it printed and how it ended. */
async function child(code: string, stdin: Blob | number, overrides: Record<string, string> = {}) {
  const dir = scratch();
  writeFileSync(join(dir, "child.ts"), code);
  const env = { ...process.env, HOME: dir, FLEETD_HOME: join(dir, ".fleetd"), NO_COLOR: "1", ...overrides };
  const proc = Bun.spawn([process.execPath, join(dir, "child.ts")], { cwd: dir, stdin, stdout: "pipe", stderr: "pipe", env });
  const [stdout, stderr, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exit };
}

/** process.stdin as Bun gives it on macOS for /dev/tty: a terminal whose stream fails at its first read. */
const kqueueStdin = `
import { Readable } from "node:stream";
const stdin = new Readable({
  read() {
    this.destroy(Object.assign(new Error("EINVAL: invalid argument, kqueue"), { code: "EINVAL", syscall: "kqueue" }));
  },
});
Object.assign(stdin, { isTTY: true, setRawMode: () => stdin });
Object.defineProperty(process, "stdin", { get: () => stdin });
`;

test("init's prompts read the answers from a piped stdin that Bun's stream reader can't watch (macOS kqueue)", async () => {
  const ran = await child(
    `${kqueueStdin}
const tty = await import(${JSON.stringify(ttyTs)});
console.log(JSON.stringify(await tty.confirm("claude on devbox isn't logged in. Log in now?", true)));
console.log(JSON.stringify(await tty.select("Which?", [{ value: "a", label: "a" }, { value: "b", label: "b" }])));
console.log(JSON.stringify(await tty.input("Name")));
`,
    new Blob(["n\n2\ndevbox\n"]),
  );
  expect(ran.stderr).not.toContain("kqueue");
  expect(ran.stdout).toBe('false\n"b"\n"devbox"\n');
  expect(ran.exit).toBe(0);
});

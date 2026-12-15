// fleetd init's prompts as `curl -fsSL https://fleetd.sh | sh` runs them: the script is on stdin, so the installer
// hands init `</dev/tty`. On macOS Bun's stream reader asks kqueue to watch that fd, which refuses /dev/tty
// ("EINVAL: invalid argument, kqueue"), and readline threw it as an uncaught error. Linux's epoll accepts /dev/tty, so
// the first test stands in for macOS: process.stdin is a stream that fails as Bun's does there, and the answers come
// on a pipe. Prompts read with blocking reads and never touch that stream.
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ttyTs = join(import.meta.dir, "../../src/cli/tty.ts");
const scratch = () => mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-prompt-"));

/** Runs `code` in a fresh bun with `stdin`; what it printed and how it ended. */
async function child(code: string, stdin: Blob | number) {
  const dir = scratch();
  writeFileSync(join(dir, "child.ts"), code);
  const proc = Bun.spawn(["bun", join(dir, "child.ts")], { cwd: dir, stdin, stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1" } });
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

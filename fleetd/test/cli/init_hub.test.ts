// `fleetd init --yes` on a hub machine with nothing installed yet: no ip (a Mac, or Linux without iproute2), no git, gh
// or claude. It must end with what needs doing, never a stack trace or a prompt for the commit author. A fresh home
// under $TMPDIR, and --no-service.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-init-hub-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a bare PATH: init lists what needs you and exits 1", async () => {
  const empty = join(dir, "empty");
  mkdirSync(empty);
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../../src/main.ts"), "init", "--yes", "--no-service", "--listen", "127.0.0.1:1"], {
    env: { PATH: empty, HOME: dir, FLEETD_HOME: join(dir, ".fleetd"), FLEETD_HUB_URL: "http://127.0.0.1:1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const said = stdout + stderr;
  expect(said).not.toContain("Executable not found");
  // No author to type: one is derived (here, with no gh or git, the neutral one) and nothing asks for it.
  expect(said).toContain("commit author fleetd until GitHub is connected");
  expect(said).not.toContain("--git-identity");
  // Its installer's own output stays hidden: the row says what it lacks. A machine with a system-wide claude (a devbox's
  // /usr/local/bin/claude, which init finds off PATH too) has nothing to install.
  if (!["/usr/local/bin/claude", "/opt/homebrew/bin/claude"].some((p) => existsSync(p))) {
    // Its installer is curl piped to bash: with neither on PATH, whichever of the two fails last is the one named.
    expect(said).toMatch(/Claude Code didn't install: it needs (curl|bash), which isn't installed/);
  }
  // The workspace isn't running, so no pairing code is minted for an address nothing answers at.
  expect(said).toContain("app pairs once the workspace runs");
  expect(said).not.toMatch(/pairing code|fleetd pair /i);
  expect(said).toContain("Fix those, then run fleetd init again; it keeps what's done.");
  expect(code).toBe(1);
}, 30_000);

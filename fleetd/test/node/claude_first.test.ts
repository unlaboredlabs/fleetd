// Claude Code installed by the node at the first Claude session of a machine that joined without it (a workspace that
// connected Claude after the join): once, however many sessions wait, never a command for the person to copy.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeAt, ensureClaude, installedClaude, type Installer } from "../../src/node/runner/claude_first.ts";
import { TESTED } from "../../src/node/runner/claude_pins.ts";

const home = () => mkdtempSync(join(tmpdir(), "claude-first-"));
const put = (path: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, 0o755);
};

test("a claude already there runs as it is", async () => {
  const h = home();
  const bin = join(h, "bin", "claude");
  put(bin);
  let installs = 0;
  const install: Installer = async () => (installs++, { ok: true, said: "" });
  expect(await ensureClaude(bin, install, h)).toBe(bin);
  expect(installs).toBe(0);
});

test("none: Anthropic's installer once at the tested version, for every session waiting on it", async () => {
  const h = home();
  const versions: string[] = [];
  const install: Installer = async (version) => {
    versions.push(version);
    await Bun.sleep(5);
    put(installedClaude(h));
    return { ok: true, said: "" };
  };
  const missing = join(h, "nowhere", "claude");
  expect(claudeAt(missing, h)).toBeUndefined();
  const got = await Promise.all([ensureClaude(missing, install, h), ensureClaude(missing, install, h)]);
  expect(got).toEqual([installedClaude(h), installedClaude(h)]);
  expect(versions).toEqual([TESTED]);
  expect(claudeAt(missing, h)).toBe(installedClaude(h));
});

test("an installer that fails says so in a person's words, and the next session tries again", async () => {
  const h = home();
  const missing = join(h, "nowhere", "claude");
  await expect(ensureClaude(missing, async () => ({ ok: false, said: "curl: (6) Could not resolve host" }), h)).rejects.toThrow(
    "Claude Code isn't installed on this machine and fleetd couldn't install it: curl: (6) Could not resolve host",
  );
  const install: Installer = async () => (put(installedClaude(h)), { ok: true, said: "" });
  expect(await ensureClaude(missing, install, h)).toBe(installedClaude(h));
});

// `fleetd uninstall` on a machine with a node (W890): it said it was done while the node, and the bot lead's claude
// under it, kept running from a deleted binary. A scratch home and fleetd dir; PATH holds only stand-ins, so no command
// can reach this machine's own systemd.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MAIN = join(import.meta.dir, "../../src/main.ts");
const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-uninstall-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
/** A machine: its home, a fleetd dir of its own (so nothing is shared with this machine's ~/.fleetd), and a PATH of
 * stand-ins that write down how they were called. */
function machine(suffix = "") {
  const home = join(dir, `m${++n}`);
  const fleetd = join(home, "fleet");
  const bin = join(home, "stand-ins");
  mkdirSync(bin, { recursive: true });
  const calls = join(home, "calls");
  for (const tool of ["systemctl", "launchctl"]) {
    writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> "${calls}"\n[ "$1" != print ]\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  for (const tool of ["rm", "rmdir"]) symlinkSync(Bun.which(tool)!, join(bin, tool));
  const env = { PATH: bin, HOME: home, FLEETD_HOME: fleetd + suffix, XDG_CONFIG_HOME: join(home, ".config"), NO_COLOR: "1" };
  const run = async (...argv: string[]) => {
    const proc = Bun.spawn([process.execPath, MAIN, ...argv], { env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, said: stdout + stderr };
  };
  const called = () => (existsSync(calls) ? readFileSync(calls, "utf8") : "");
  return { home, fleetd, run, called };
}

const unitFor = (m: ReturnType<typeof machine>) =>
  process.platform === "darwin" ? join(m.home, "Library/LaunchAgents/sh.fleetd.node.plist") : join(m.home, ".config/systemd/user/fleetd-node.service");

/** What `machine add` or `init --join` leaves: the node's unit, its settings, a session host's dir and the binary,
 * here one that writes down that it was asked to stop the agents. */
function joined(m: ReturnType<typeof machine>) {
  const node = join(m.fleetd, "node");
  mkdirSync(join(node, "hosts/s1"), { recursive: true });
  writeFileSync(join(node, "node.json"), JSON.stringify({ hub: "http://hub.example:4790", machineId: "vps1", enrolled: true }));
  mkdirSync(join(m.fleetd, "bin"), { recursive: true });
  writeFileSync(join(m.fleetd, "bin/fleetd"), `#!/bin/sh\necho "fleetd $*" >> "${join(m.home, "calls")}"\necho "stopped 1 agent session(s)"\n`);
  chmodSync(join(m.fleetd, "bin/fleetd"), 0o755);
  mkdirSync(join(unitFor(m), ".."), { recursive: true });
  writeFileSync(unitFor(m), `[Service]\nExecStart=${m.fleetd}/bin/fleetd node run --home ${node}\n`);
}

test.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
  "uninstall stops and removes this machine's node and the agents it left running",
  async () => {
    const m = machine();
    joined(m);
    const out = await m.run("uninstall");
    expect(out.code, out.said).toBe(0);
    expect(existsSync(unitFor(m)), "the node's unit is gone").toBe(false);
    const called = m.called();
    if (process.platform === "linux") expect(called).toContain("systemctl --user disable --now fleetd-node.service");
    else expect(called).toContain(`launchctl bootout gui/${process.getuid!()}/sh.fleetd.node`);
    expect(called).toContain(`fleetd session-host stop-all ${join(m.fleetd, "node/hosts")}`);
    expect(out.said).toContain("stopped 1 agent session(s)");
    // A worker that joined by itself: the hub elsewhere still lists it.
    expect(out.said).toContain("the workspace at http://hub.example:4790 still lists vps1");
    expect(out.said).toContain(`kept the agents' folders and logs in ${join(m.fleetd, "node")}; --purge deletes them`);
    // No hub here: nothing about a hub's data.
    expect(out.said).not.toContain("workspace's data");

    // --purge on a machine with no hub deletes the node's files, and isn't refused for the hub it never had.
    joined(m);
    const purged = await m.run("uninstall", "--purge");
    expect(purged.code, purged.said).toBe(0);
    expect(existsSync(join(m.fleetd, "node")), purged.said).toBe(false);
  },
  30_000,
);

test("uninstall leaves another fleet's node alone", async () => {
  const m = machine();
  joined(m);
  writeFileSync(unitFor(m), "[Service]\nExecStart=/somewhere/else/fleetd node run --home /somewhere/else/node\n");
  const out = await m.run("uninstall");
  expect(out.code, out.said).toBe(0);
  expect(existsSync(unitFor(m))).toBe(true);
  expect(m.called()).not.toContain("stop-all");
});

/** A file of `size` bytes, its folders made. */
const put = (path: string, text = "x") => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};
/** Claude Code as Anthropic's installer leaves it, with the person's sign-in beside it. */
function claude(m: ReturnType<typeof machine>) {
  const version = join(m.home, ".local/share/claude/versions/2.1.400");
  put(version, "a".repeat(5000));
  mkdirSync(join(m.home, ".local/bin"), { recursive: true });
  symlinkSync(version, join(m.home, ".local/bin/claude"));
  put(join(m.home, ".claude/projects/chat.jsonl"));
}
const settings = (m: ReturnType<typeof machine>) => join(m.home, ".claude/settings.json");

test("uninstall deletes what fleetd downloaded and installed, puts Claude Code's updates back, and keeps the person's data", async () => {
  const m = machine();
  claude(m);
  put(settings(m), JSON.stringify({ model: "x", env: { DISABLE_AUTOUPDATER: "1" } }));
  put(join(m.home, ".local/bin/gh"));
  put(join(m.fleetd, "installed.json"), JSON.stringify({ claude: true, files: [join(m.home, ".local/bin/gh")], updatesOff: [settings(m)] }));
  put(join(m.fleetd, "node/browser/ms-playwright/chromium-1/chrome"), "c".repeat(3_000_000));
  put(join(m.fleetd, "node/browser/npm-cache/_cacache/x"));
  put(join(m.fleetd, "node/bin/fleetd-bun-1"));
  put(join(m.fleetd, "tools/node/bin/node"));
  mkdirSync(join(m.fleetd, "bin"), { recursive: true });
  symlinkSync(join(m.fleetd, "tools/node/bin/node"), join(m.fleetd, "bin/node"));
  put(join(m.fleetd, "codex/1/codex"));
  // The person's: the workspace, the vault's key, a bot's kept sign-ins and an agent's work.
  const kept = ["hub/hub.sqlite", "vault/key", "node/browser/kept/app/Cookies", "node/worktrees/w1/file.ts"].map((p) => join(m.fleetd, p));
  for (const path of kept) put(path);

  const out = await m.run("uninstall");
  expect(out.code, out.said).toBe(0);
  for (const path of kept) expect(existsSync(path), path).toBe(true);
  expect(readdirSync(m.fleetd).sort()).toEqual(["bin", "hub", "node", "vault"]);
  expect(readdirSync(join(m.fleetd, "bin"))).toEqual([]);
  expect(readdirSync(join(m.fleetd, "node")).sort()).toEqual(["browser", "worktrees"]);
  expect(readdirSync(join(m.fleetd, "node/browser"))).toEqual(["kept"]);
  expect(readdirSync(join(m.home, ".local/bin"))).toEqual([]);
  expect(existsSync(join(m.home, ".local/share/claude"))).toBe(false);
  expect(existsSync(join(m.home, ".claude/projects/chat.jsonl")), "chats stay").toBe(true);
  expect(JSON.parse(readFileSync(settings(m), "utf8"))).toEqual({ model: "x" });
  expect(out.said).toContain("deleted what fleetd downloaded for its agents: Chrome, Node.js, Codex and copies of fleetd (3.0 MB)");
  expect(out.said).toContain("removed Claude Code, which fleetd had installed");
  expect(out.said).toContain("turned Claude Code's own updates on again in ~/.claude/settings.json");
  expect(out.said).toContain(`kept the workspace's data in ${join(m.fleetd, "hub")}`);
});

test("uninstall leaves the person's own Claude Code, gh and settings alone", async () => {
  const m = machine();
  claude(m);
  put(join(m.home, ".local/bin/gh"));
  put(settings(m), JSON.stringify({ env: { DISABLE_AUTOUPDATER: "1" } }));
  put(join(m.fleetd, "hub/hub.sqlite"));
  const out = await m.run("uninstall");
  expect(out.code, out.said).toBe(0);
  expect(readdirSync(join(m.home, ".local/bin")).sort()).toEqual(["claude", "gh"]);
  expect(JSON.parse(readFileSync(settings(m), "utf8"))).toEqual({ env: { DISABLE_AUTOUPDATER: "1" } });
  expect(out.said).toContain("take DISABLE_AUTOUPDATER out of it");
  expect(out.said).not.toContain("which fleetd had installed");

  // Installed by fleetd, then replaced by the person: a launcher that points elsewhere is theirs.
  rmSync(join(m.home, ".local/bin/claude"));
  put(join(m.home, "npm/claude"));
  symlinkSync(join(m.home, "npm/claude"), join(m.home, ".local/bin/claude"));
  put(join(m.fleetd, "installed.json"), JSON.stringify({ claude: true }));
  await m.run("uninstall");
  expect(existsSync(join(m.home, ".local/bin/claude"))).toBe(true);

  // Another workspace's fleetd on this machine uses the same Claude Code.
  const shared = machine();
  joined(shared);
  writeFileSync(unitFor(shared), "[Service]\nExecStart=/somewhere/else/fleetd node run --home /somewhere/else/node\n");
  claude(shared);
  put(join(shared.fleetd, "installed.json"), JSON.stringify({ claude: true }));
  await shared.run("uninstall");
  expect(existsSync(join(shared.home, ".local/bin/claude"))).toBe(true);
});

test("uninstall removes linked download folders without changing their targets", async () => {
  for (const flags of [[], ["--purge"]]) {
    const m = machine();
    const outside = join(m.home, "other");
    put(join(outside, "node/kept"));
    put(join(outside, "ms-playwright/kept"));
    mkdirSync(join(m.fleetd, "node"), { recursive: true });
    symlinkSync(outside, join(m.fleetd, "tools"));
    symlinkSync(outside, join(m.fleetd, "node/browser"));
    // The person's own links outside the install stay in place too.
    put(join(outside, "bin/gh"));
    symlinkSync(outside, join(m.home, ".local"));
    put(join(m.fleetd, "installed.json"), JSON.stringify({ files: [join(m.home, ".local/bin/gh")] }));

    const out = await m.run("uninstall", ...flags);
    expect(out.code, out.said).toBe(0);
    expect(existsSync(join(outside, "node/kept"))).toBe(true);
    expect(existsSync(join(outside, "ms-playwright/kept"))).toBe(true);
    expect(existsSync(join(m.home, ".local/bin/gh"))).toBe(true);
    expect(existsSync(join(m.fleetd, "tools"))).toBe(false);
    expect(existsSync(join(m.fleetd, "node/browser"))).toBe(false);
  }
});

test("uninstall leaves a linked fleetd home alone with or without a trailing slash", async () => {
  for (const suffix of ["/", "/.", ""]) {
    const m = machine(suffix);
    const other = join(m.home, "other");
    put(join(other, "codex/kept"));
    symlinkSync(other, m.fleetd);
    const out = await m.run("uninstall");
    expect(out.code, out.said).toBe(0);
    expect(existsSync(join(m.fleetd, "codex/kept"))).toBe(true);
  }
});

test("plain uninstall keeps the link to the node's enrollment and worktrees", async () => {
  const m = machine();
  const other = join(m.home, "other");
  put(join(other, "worktrees/repo/file"));
  mkdirSync(m.fleetd);
  const node = join(m.fleetd, "node");
  symlinkSync(other, node);
  joined(m);
  const out = await m.run("uninstall");
  expect(out.code, out.said).toBe(0);
  expect(existsSync(join(node, "node.json"))).toBe(true);
  expect(existsSync(join(node, "worktrees/repo/file"))).toBe(true);
});

test("an inaccessible Claude settings folder does not interrupt purge", async () => {
  for (const directory of [true, false]) {
    const m = machine();
    put(join(m.fleetd, "hub/hub.sqlite"));
    put(join(m.fleetd, "node/worktrees/repo/file"));
    const path = join(m.home, ".claude");
    if (directory) mkdirSync(path, { mode: 0 });
    else put(path);
    try {
      const out = await m.run("uninstall", "--purge");
      expect(out.code, out.said).toBe(0);
      expect(existsSync(join(m.fleetd, "node"))).toBe(false);
      expect(existsSync(join(m.fleetd, "hub"))).toBe(false);
    } finally {
      if (directory) chmodSync(path, 0o700);
    }
  }
});

test("uninstall explains how to restore updates when the recorded settings file is linked", async () => {
  const m = machine();
  const target = join(m.home, "dotfiles/settings.json");
  const content = JSON.stringify({ env: { DISABLE_AUTOUPDATER: "1" } });
  put(target, content);
  mkdirSync(join(m.home, ".claude"));
  symlinkSync(target, settings(m));
  put(join(m.fleetd, "installed.json"), JSON.stringify({ updatesOff: [settings(m)] }));
  const out = await m.run("uninstall");
  expect(out.code, out.said).toBe(0);
  expect(out.said).toContain("~/.claude/settings.json");
  expect(out.said).toContain("take DISABLE_AUTOUPDATER out of it");
  expect(readFileSync(target, "utf8")).toBe(content);
});

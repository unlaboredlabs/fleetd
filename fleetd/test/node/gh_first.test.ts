// gh installed by the node the first time it needs it: a GitHub repo added after the machine joined without gh (its
// workspace had no GitHub repo then). Its first clone installs gh first and says so in the clone's progress; once,
// however many wait; never a command for the person to copy. And no `gh auth login` there either: the clone reads a
// private repo with the token the workspace sends for it.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clone, type Progress } from "../../src/node/actions/clone.ts";
import { type CallContext, nodeCall } from "../../src/node/actions/calls.ts";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import { withGithubTokens } from "../../src/node/repos/github.ts";
import { cloneToken } from "../../src/hub/projects/discover.ts";
import type { Hub } from "../../src/hub/api/hub.ts";
import { ensureGh, GH_INSTALLING, ghAt, type GhInstaller, githubCheckout, installedGh, onGithub } from "../../src/node/runner/gh_first.ts";
import { progressDue } from "../../src/hub/projects/adding.ts";

let dir: string;
let home: string;
// What the tests change or clear: the shell's own git config (its GIT_CONFIG_* entries, a global file, the system's)
// and its GitHub login never reach the git these tests run.
const ISOLATED = ["PATH", "HOME", "GH_TOKEN", "GITHUB_TOKEN", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "XDG_CONFIG_HOME", "GIT_CONFIG_COUNT"];
const saved: Record<string, string | undefined> = {};
// git's own binary, from its exec path: the `git` on PATH may be a wrapper that runs whichever `git` PATH finds next,
// which in a PATH of this one alone is itself, forever.
const git = join(new TextDecoder().decode(Bun.spawnSync(["git", "--exec-path"]).stdout).trim(), "git");

// A PATH with git and nothing else (no gh), a fresh home, and no git config but the tests' own.
beforeEach(() => {
  for (const k of Object.keys(process.env)) if (ISOLATED.includes(k) || k.startsWith("GIT_CONFIG_")) saved[k] = process.env[k];
  for (const k of Object.keys(process.env)) if (k.startsWith("GIT_CONFIG_") || k === "GH_TOKEN" || k === "GITHUB_TOKEN") delete process.env[k];
  dir = mkdtempSync(join(tmpdir(), "gh-first-"));
  home = join(dir, "home");
  const bin = join(dir, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  symlinkSync(git, join(bin, "git"));
  Object.assign(process.env, { PATH: bin, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (ISOLATED.includes(k) || k.startsWith("GIT_CONFIG_")) delete process.env[k];
  for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
  for (const k of Object.keys(saved)) delete saved[k];
  rmSync(dir, { recursive: true, force: true });
});

const fakeGh = (at: string) => {
  mkdirSync(join(at, ".."), { recursive: true });
  writeFileSync(at, "#!/bin/sh\nexit 1\n");
  chmodSync(at, 0o755);
};

test("GitHub URLs and remotes, in each form git takes them", () => {
  for (const url of ["https://github.com/acme/storefront", "https://x-access-token@github.com/acme/s.git", "git@github.com:acme/s.git", "ssh://git@github.com/acme/s"]) {
    expect(onGithub(url)).toBe(true);
  }
  for (const url of ["https://gitlab.com/acme/s", "https://github.com.evil.dev/acme/s", "file:///tmp/s", "/srv/git/s"]) expect(onGithub(url)).toBe(false);
});

test("none here: one install for every clone and session waiting, and the sessions this node starts find it", async () => {
  let installs = 0;
  const install: GhInstaller = async () => {
    installs++;
    await Bun.sleep(5);
    fakeGh(installedGh(home));
    return { bin: installedGh(home) };
  };
  expect(ghAt(home)).toBeUndefined();
  expect(await Promise.all([ensureGh(install, home), ensureGh(install, home)])).toEqual([installedGh(home), installedGh(home)]);
  expect(installs).toBe(1);
  expect(process.env.PATH?.split(":")[0]).toBe(join(home, ".local", "bin"));
  expect(await ensureGh(install, home)).toBe(installedGh(home));
  expect(installs).toBe(1);
});

test("an install that fails says why in a person's words, and the next need tries again", async () => {
  await expect(ensureGh(async () => ({ why: "GitHub answered 503 for gh 2.106.0" }), home)).rejects.toThrow(
    "gh isn't installed on this machine and fleetd couldn't install it: GitHub answered 503 for gh 2.106.0",
  );
  expect(await ensureGh(async () => (fakeGh(installedGh(home)), { bin: installedGh(home) }), home)).toBe(installedGh(home));
});

/** A bare repo standing in for github.com/acme/storefront: git reads github.com's URLs as its folder. */
function githubStandIn(): string {
  const bare = join(dir, "storefront.git");
  const work = join(dir, "work");
  const run = (...args: string[]) => expect(Bun.spawnSync(["git", ...args], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
  run("init", "-q", "--bare", bare);
  run("init", "-q", work);
  run("-C", work, "-c", "user.name=t", "-c", "user.email=t@devbox", "commit", "-q", "--allow-empty", "-m", "first");
  run("-C", work, "push", "-q", bare, "HEAD:refs/heads/main");
  run("-C", bare, "symbolic-ref", "HEAD", "refs/heads/main");
  Object.assign(process.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.file://${bare}.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/acme/storefront" });
  return "https://github.com/acme/storefront";
}

test("a GitHub repo's first clone on a machine without gh installs gh first, saying so, then clones", async () => {
  const url = githubStandIn();
  const said: Progress[] = [];
  let installs = 0;
  const install = () => {
    installs++;
    fakeGh(installedGh(home));
    return Promise.resolve(installedGh(home));
  };
  try {
    const dest = join(dir, "clones", "storefront");
    await clone(url, dest, "add-1", (p) => said.push(p), { installGh: install });
    expect(said[0]).toEqual({ phase: "starting", detail: GH_INSTALLING });
    expect(installs).toBe(1);
    expect(githubCheckout(dest)).toBe(true);
    // The next one finds it.
    await clone(url, join(dir, "clones", "again"), "add-2", (p) => said.push(p), { installGh: install });
    expect(installs).toBe(1);
  } finally {
    for (const k of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) delete process.env[k];
  }
});

test("a failed install doesn't stop a clone that needs no login", async () => {
  const url = githubStandIn();
  const said: Progress[] = [];
  try {
    await clone(url, join(dir, "clones", "storefront"), "add-1", (p) => said.push(p), { installGh: () => Promise.reject(new Error("gh isn't installed")) });
    expect(said[0]?.detail).toBe(GH_INSTALLING);
  } finally {
    for (const k of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) delete process.env[k];
  }
});

test("a repo elsewhere clones without gh, and no install", async () => {
  const said: Progress[] = [];
  const bare = join(dir, "plain.git");
  Bun.spawnSync(["git", "init", "-q", "--bare", bare]);
  await clone(`file://${bare}`, join(dir, "clones", "plain"), "add-1", (p) => said.push(p), { installGh: () => Promise.reject(new Error("no install expected")) });
  expect(said.some((p) => p.detail === GH_INSTALLING)).toBe(false);
});

test("the hub passes the install line on, then git's own words replace it", () => {
  const last = { atMs: 0, phase: "starting" as const, percent: 0 };
  expect(progressDue(last, "starting", 0, 10, GH_INSTALLING)).toBe(true);
  const installing = { ...last, detail: GH_INSTALLING };
  expect(progressDue(installing, "starting", 0, 20, GH_INSTALLING)).toBe(false);
  expect(progressDue(installing, "starting", 0, 30, undefined)).toBe(true);
  // git's own counts in the starting phase carry no words: they don't flood.
  expect(progressDue(last, "starting", 0, 40, undefined)).toBe(false);
});

test("git given the workspace's token asks GitHub with it, not the machine's own login; a placeholder or none leaves that login", () => {
  // A machine whose own helper (its gh login, in its global git config) answers for github.com.
  const global = join(dir, "gitconfig");
  writeFileSync(global, `[credential]\n\thelper = "!f() { echo username=machine; echo password=machine-login; }; f"\n`);
  const fill = (token?: string) => {
    const env = withGithubTokens({ ...process.env, GIT_CONFIG_GLOBAL: global, GIT_TERMINAL_PROMPT: "0" } as Record<string, string>, token);
    const r = Bun.spawnSync(["git", "credential", "fill"], {
      env,
      stdin: new TextEncoder().encode("protocol=https\nhost=github.com\npath=acme/storefront.git\n\n"),
      stdout: "pipe",
      stderr: "pipe",
    });
    // Never on its command line: the token is in the environment of git alone.
    expect(JSON.stringify(Object.entries(env).filter(([k]) => k.startsWith("GIT_CONFIG_")))).not.toContain("ghs_workspace");
    return r.stdout.toString();
  };
  for (const token of ["ghs_workspace", "ghs_123_header.payload.sig-nature"]) {
    const said = fill(token);
    expect(said).toContain("username=x-access-token");
    expect(said).toContain(`password=${token}`);
    expect(said).not.toContain("machine-login");
  }
  expect(fill(undefined)).toContain("password=machine-login");
  expect(fill("fleetd-github-token-not-renewed-ask-your-lead")).toContain("password=machine-login");
});

test("a clone with an unreadable or invalid workspace token refuses before asking git", async () => {
  const boxKey = loadOrCreateBoxKey(home);
  const ctx: CallContext = { home, boxKey, claudeBin: "", projectRoot: () => home, sessionCwd: () => undefined, runnerEnv: () => ({}), send: () => {} };
  const run = (token: string) => nodeCall(ctx, { op: "repo_clone", addId: "add", url: "https://github.com/acme/storefront", dest: "relative", token });
  await expect(run("unreadable")).rejects.toThrow("relink");
  await expect(run(Buffer.from(boxKey.seal(Buffer.from("invalid"))).toString("base64"))).rejects.toThrow("GitHub App");
});

test("the token stays out of the clone: its config keeps the plain URL and no helper", async () => {
  const url = githubStandIn();
  try {
    fakeGh(installedGh(home));
    const dest = join(dir, "clones", "storefront");
    await clone(url, dest, "add-1", () => {}, { token: "ghs_workspace" });
    const config = readFileSync(join(dest, ".git", "config"), "utf8");
    expect(config).not.toContain("ghs_workspace");
    expect(config).not.toContain("helper");
    expect(config).toContain("url = https://github.com/acme/storefront");
  } finally {
    for (const k of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) delete process.env[k];
  }
});

test("the hub sends a token only for a GitHub repo", async () => {
  const hub = {} as Hub;
  for (const url of ["https://gitlab.com/acme/storefront", "git@github.com:acme/storefront.git", "file:///srv/storefront"]) {
    expect(await cloneToken(hub, "laptop", url)).toBeUndefined();
  }
});

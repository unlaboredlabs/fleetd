// git on GitCafe and Origin with the order's FLEETD_GIT_TOKEN (shared/git_login.ts), with real git against stand-in
// hosts on this machine (../git-stand-in.ts): an agent's git (node/order_token.ts) and the node's own
// (node/repos/github.ts) clone and push with it at the host it belongs to, and never offer it to another site, a
// redirect's or a submodule's included; it sits in no command line, no helper the machine has, and nothing git prints.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { addressOf, configFor, GIT_TOKEN_ENV, helperFor, hostOfToken, LOGINS, tokenHostOf, tokenRemote } from "../../src/shared/git_login.ts";
import { ownNumber, prUrl } from "../../src/shared/git_host.ts";
import { addToPath, script } from "../../src/node/order_token.ts";
import { isGitToken, keepTokens, keptToken, tokenEnv, useGithubTokens, withGithubTokens } from "../../src/node/repos/github.ts";
import { deliverOrderVar, orderScriptPath, orderVarsForSpawn } from "../../src/node/secrets/env.ts";
import { loadSessionMasker } from "../../src/node/mask_output.ts";
import { prHead } from "../../src/node/worktree/index.ts";
import type { RunOutcome } from "../../src/node/cmd/index.ts";
import { syncIn, type BoxFs } from "../../src/node/sandbox/remote/files.ts";
import { standIn, type StandIn } from "../git-stand-in.ts";

const TOKEN = "gct_standin0token1for2the3order";
const RENEWED = "gct_standin9renewed8for7the6order";

const dirs: string[] = [];
const servers: StandIn[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  useGithubTokens(undefined);
});

const CLEAN = { GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };

function tmp(): string {
  const d = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-git-hosts-"));
  dirs.push(d);
  return d;
}

function sh(cwd: string, cmd: string, env: Record<string, string> = {}): string {
  const r = Bun.spawnSync(["sh", "-c", cmd], { cwd, env: { PATH: process.env.PATH ?? "", HOME: cwd, ...CLEAN, ...env }, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/** `cmd` run beside the stand-in hosts, which answer from this process: never a blocking spawn. */
async function ran(cmd: string[], cwd: string, env: Record<string, string | undefined>): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(cmd, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

/** A bare repo `path` under `root` with one commit on main, and what else `more` commits there. */
function bare(root: string, path: string, more?: (work: string) => void): string {
  const at = join(root, path);
  mkdirSync(join(at, ".."), { recursive: true });
  sh(root, `git init -q --bare -b main '${at}'`);
  const work = mkdtempSync(join(root, "work-"));
  sh(work, `git init -q -b main . && echo one > a.txt && git add -A && git commit -qm one`);
  more?.(work);
  sh(work, `git push -q '${at}' HEAD:main`);
  rmSync(work, { recursive: true, force: true });
  return at;
}

/**
 * A machine with an order on a repo at a stand-in GitCafe (`host`, which takes the order's token alone) beside another
 * site (`elsewhere`, a different name and port, which asks for a login of its own): an agent's `git` is the wrapper,
 * with the order's script holding the token.
 */
function machine(o: { redirectAfterLogin?: boolean } = {}) {
  const root = tmp();
  const elsewhereRoot = join(root, "elsewhere");
  mkdirSync(elsewhereRoot);
  bare(elsewhereRoot, "other/lib.git");
  const elsewhere = standIn({ root: elsewhereRoot, password: "elsewhere-password", user: "someone", name: "localhost" });
  const hostRoot = join(root, "host");
  mkdirSync(hostRoot);
  bare(hostRoot, "acme/shop.git");
  const host = standIn({
    root: hostRoot,
    password: TOKEN,
    redirect: { from: "/acme/moved.git", to: `${elsewhere.address}/other/lib.git`, afterLogin: o.redirectAfterLogin ?? true },
  });
  servers.push(host, elsewhere);
  const home = join(root, "home");
  mkdirSync(home);
  const order = join(root, "W7.sh");
  const hold = (token: string | undefined) => writeFileSync(order, `${token === undefined ? "" : `export ${GIT_TOKEN_ENV}='${token}'\n`}export OTHER='x'\n`);
  hold(TOKEN);
  // The machine's own helper, as a person's keychain or store: never asked for the host, and never told its token.
  const stored = join(root, "stored-credentials");
  const global = join(root, "gitconfig");
  writeFileSync(global, `[credential]\n\thelper = store --file=${stored}\n[protocol "file"]\n\tallow = always\n`);
  /** The node's own environment: no wrapper, no order's script. */
  const plain: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, GIT_CONFIG_GLOBAL: global, ...CLEAN };
  const env: Record<string, string> = { ...plain };
  addToPath(home, env, order, ["/bin/false"], { gitcafe: host.address });
  /** `git args` as an agent's shell runs it, with git saying every command it starts (GIT_TRACE). */
  const git = (cwd: string, args: string[], extra: Record<string, string> = {}) => ran(["sh", "-c", 'exec git "$@"', "sh", ...args], cwd, { ...env, GIT_TRACE: "1", ...extra });
  return { root, host, elsewhere, hostRoot, elsewhereRoot, home, env, plain, order, hold, stored, git };
}

test("an agent's git clones and pushes at the order's host with FLEETD_GIT_TOKEN, renewed between calls, and it is in no command line", async () => {
  const m = machine();
  const clone = await m.git(m.root, ["clone", "-q", `${m.host.address}/acme/shop.git`, "shop"]);
  expect(clone.code).toBe(0);
  expect(m.host.offered).toContain(`${LOGINS.gitcafe.user}:${TOKEN}`);
  const shop = join(m.root, "shop");
  writeFileSync(join(shop, "b.txt"), "two\n");
  expect((await m.git(shop, ["add", "-A"])).code).toBe(0);
  expect((await m.git(shop, ["commit", "-qm", "two"])).code).toBe(0);
  const push = await m.git(shop, ["push", "-q", "origin", "HEAD:refs/heads/fleetd/T1-work"]);
  expect(push.code).toBe(0);
  expect(sh(join(m.hostRoot, "acme/shop.git"), "git rev-parse refs/heads/fleetd/T1-work")).toBe(sh(shop, "git rev-parse HEAD"));
  // The host ends the first token and the workspace hands a new one: the next call reads it from the order's script.
  m.host.take(RENEWED);
  expect((await m.git(shop, ["ls-remote", "-q", "origin"])).code).not.toBe(0);
  m.hold(RENEWED);
  const again = await m.git(shop, ["ls-remote", "-q", "origin"]);
  expect(again.code).toBe(0);
  // Every command git started is in its trace, the helper's own included: none holds a token.
  const said = clone.err + push.err + again.err + clone.out + push.out + again.out;
  expect(said).toContain("run_command");
  expect(said).not.toContain(TOKEN);
  expect(said).not.toContain(RENEWED);
  // The machine's own helper was never told to keep it, and the checkout's config holds none.
  expect(existsSync(m.stored)).toBe(false);
  expect(readFileSync(join(shop, ".git/config"), "utf8")).not.toContain("gct_");
  // Taken out of the order's script, it is gone from the next call, whatever the agent's shell still held.
  m.hold(undefined);
  const before = m.host.offered.length;
  expect((await m.git(shop, ["ls-remote", "-q", "origin"], { [GIT_TOKEN_ENV]: RENEWED })).code).not.toBe(0);
  expect(m.host.offered.slice(before)).toEqual([]);
});

test("a redirect to another site never carries the token there, before or after the login", async () => {
  for (const redirectAfterLogin of [true, false]) {
    const m = machine({ redirectAfterLogin });
    const r = await m.git(m.root, ["clone", "-q", `${m.host.address}/acme/moved.git`, "moved"]);
    // The other site asks for a login of its own, and git has none for it.
    expect(r.code).not.toBe(0);
    expect(m.elsewhere.requests).toBeGreaterThan(0);
    expect(m.elsewhere.offered).toEqual([]);
    expect(r.err).not.toContain(TOKEN);
    expect(existsSync(m.stored)).toBe(false);
    if (redirectAfterLogin) expect(m.host.offered).toContain(`${LOGINS.gitcafe.user}:${TOKEN}`);
    for (const s of servers.splice(0)) s.stop();
  }
});

test("a submodule on another site is asked for with no token, while the repo itself clones with it", async () => {
  const m = machine();
  const at = join(m.hostRoot, "acme/shop.git");
  const work = join(m.root, "seed");
  sh(m.root, `git clone -q '${at}' seed`);
  writeFileSync(join(work, ".gitmodules"), `[submodule "lib"]\n\tpath = lib\n\turl = ${m.elsewhere.address}/other/lib.git\n`);
  const lib = sh(join(m.elsewhereRoot, "other/lib.git"), "git rev-parse main");
  sh(work, `git update-index --add --cacheinfo 160000,${lib},lib && git add .gitmodules && git commit -qm 'a submodule elsewhere' && git push -q origin HEAD:main`);
  const r = await m.git(m.root, ["clone", "-q", "--recurse-submodules", `${m.host.address}/acme/shop.git`, "with-lib"]);
  expect(existsSync(join(m.root, "with-lib", ".gitmodules"))).toBe(true);
  expect(m.host.offered).toContain(`${LOGINS.gitcafe.user}:${TOKEN}`);
  // git went to the other site for the submodule, and offered it nothing.
  expect(m.elsewhere.requests).toBeGreaterThan(0);
  expect(m.elsewhere.offered).toEqual([]);
  expect(r.code).not.toBe(0);
  expect(r.err + r.out).not.toContain(TOKEN);
  expect(existsSync(m.stored)).toBe(false);
});

test("a token of another host's kind, or of none, is bound nowhere; an order on GitHub gets no helper at all", async () => {
  const m = machine();
  for (const token of ["oit_standin0token1of2another3host", "ghs_a_github_token_in_the_wrong_place", "fleetd-github-token-not-renewed-ask-your-lead"]) {
    m.hold(token);
    const before = m.host.offered.length;
    expect((await m.git(m.root, ["ls-remote", "-q", `${m.host.address}/acme/shop.git`])).code).not.toBe(0);
    expect(m.host.offered.slice(before)).toEqual([]);
  }
  // What the wrapper gives git, seen by a stand-in git that prints it.
  const tools = join(m.root, "tools");
  mkdirSync(tools);
  writeFileSync(join(tools, "git"), `#!/bin/sh\nprintf '%s|%s|%s|%s' "\${GIT_CONFIG_COUNT:-}" "\${GIT_CONFIG_KEY_0:-}" "\${GIT_CONFIG_KEY_1:-}" "\${GIT_CONFIG_KEY_2:-}"\n`);
  chmodSync(join(tools, "git"), 0o755);
  const seen = (extra: Record<string, string> = {}) =>
    Bun.spawnSync(["sh", "-c", "exec git push"], { env: { ...m.env, PATH: `${m.env.PATH!.split(":")[0]}:${tools}:/usr/bin:/bin`, ...extra }, stdout: "pipe" }).stdout.toString();
  writeFileSync(m.order, "export GH_TOKEN='ghs_an_order_on_github'\n");
  expect(seen()).toBe("|||");
  m.hold(TOKEN);
  const key = `credential.${m.host.address}.helper`;
  expect(seen()).toBe(`2|${key}|${key}|`);
  // What git was already given stays, ours after it.
  expect(seen({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null" })).toBe(`3|core.hooksPath|${key}|${key}`);
});

test("the wrapper and the helper name each host's own address, and hold no token", async () => {
  expect(addressOf("gitcafe")).toBe("https://git.cafe");
  expect(addressOf("origin")).toBe("https://origin.cursor.com");
  expect(configFor("origin").map(([k]) => k)).toEqual(["credential.https://origin.cursor.com.helper", "credential.https://origin.cursor.com.helper"]);
  // The first clears every helper the machine has for the address.
  expect(configFor("origin")[0]![1]).toBe("");
  const text = script("/home/node", "git", ["/usr/bin/fleetd"]);
  expect(text).toContain("address='https://git.cafe'");
  expect(text).toContain("address='https://origin.cursor.com'");
  expect(script("/home/node", "gh", ["/usr/bin/fleetd"])).not.toContain(GIT_TOKEN_ENV);
  expect(helperFor("gitcafe")).toContain(`"$${GIT_TOKEN_ENV}"`);
  expect(hostOfToken(TOKEN)).toBe("gitcafe");
  expect(hostOfToken("oit_abcdefgh")).toBe("origin");
  for (const not of [undefined, "", "gct_", "gct_short", "ghs_abcdefghijkl", "gct_with space1234", "gct_with'quote1234", "gct_line\nbreak1234", `gct_${"a".repeat(3000)}`]) {
    expect(hostOfToken(not)).toBeUndefined();
  }
  expect(tokenHostOf("acme/shop")).toBeUndefined();
  expect(tokenHostOf("git.cafe/acme/shop")).toBe("gitcafe");
  expect(tokenRemote("https://origin.cursor.com/git/acme/shop.git")).toEqual({ host: "origin", repo: "origin.cursor.com/acme/shop" });
  // Only the host's own HTTPS address: never plain HTTP, a login in the address, or a look-alike name.
  for (const not of ["http://git.cafe/acme/shop", "https://someone@git.cafe/acme/shop", "https://git.cafe.example.com/acme/shop", "https://github.com/acme/shop", undefined]) {
    expect(tokenRemote(not)).toBeUndefined();
  }
});

test("the node's own git takes a host's token for that host alone, past the machine's own helpers", async () => {
  const m = machine();
  const env = withGithubTokens({ ...m.plain, GIT_TRACE: "1" }, TOKEN, { gitcafe: m.host.address });
  const run = (args: string[]) => ran(["git", ...args], m.root, env);
  const ok = await run(["ls-remote", "-q", `${m.host.address}/acme/shop.git`]);
  expect(ok.code).toBe(0);
  expect(ok.err).not.toContain(TOKEN);
  expect((await run(["ls-remote", "-q", `${m.elsewhere.address}/other/lib.git`])).code).not.toBe(0);
  expect(m.elsewhere.offered).toEqual([]);
  expect(existsSync(m.stored)).toBe(false);
  // At the real address by default, and GitHub's token where it always went.
  expect(withGithubTokens({} as Record<string, string | undefined>, TOKEN).GIT_CONFIG_KEY_1).toBe("credential.https://git.cafe.helper");
  const github = withGithubTokens({} as Record<string, string | undefined>, "ghs_abc");
  expect([github.GIT_CONFIG_COUNT, github.GIT_CONFIG_KEY_1, github[GIT_TOKEN_ENV]]).toEqual(["2", "credential.https://github.com.helper", "ghs_abc"]);
  expect(withGithubTokens({}, "not-a-token")).toEqual({});
  expect(isGitToken(TOKEN) && isGitToken("ghs_abc") && !isGitToken("fleetd-github-token-not-renewed-ask-your-lead")).toBe(true);
  expect(tokenEnv(TOKEN)).toEqual({ [GIT_TOKEN_ENV]: TOKEN });
  expect(tokenEnv("ghs_abc")).toEqual({ GH_TOKEN: "ghs_abc" });
  expect(tokenEnv(undefined)).toEqual({});
});

test("the runner keeps a host's token under its repo there, and its git answers that repo at that host with it alone", async () => {
  const m = machine();
  bare(m.hostRoot, "acme/other.git");
  const home = join(m.root, "runner");
  const sealed = (t: string) => Buffer.from(t).toString("base64");
  const box = { open: (b: Uint8Array) => new Uint8Array(b) };
  const kept = keepTokens(
    home,
    {
      "git.cafe/Acme/Shop": sealed(TOKEN),
      "acme/storefront": sealed("ghs_github_token"),
      // A token under a repo of another host than its own is never kept.
      "origin.cursor.com/acme/shop": sealed(TOKEN),
      "acme/site": sealed(TOKEN),
      "git.cafe/acme/site": sealed("ghs_github_token"),
      "git.cafe/acme/../etc": sealed(TOKEN),
    },
    box,
  );
  expect(kept).toBe(2);
  useGithubTokens(home);
  expect(keptToken("https://git.cafe/acme/shop.git")).toBe(TOKEN);
  expect(keptToken("https://github.com/acme/storefront")).toBe("ghs_github_token");
  expect(keptToken("https://origin.cursor.com/acme/shop")).toBeUndefined();
  expect(keptToken("https://git.cafe/acme/site")).toBeUndefined();
  const env = withGithubTokens({ ...m.plain, GIT_TRACE: "1" }, undefined, { gitcafe: m.host.address });
  const run = (url: string) => ran(["git", "ls-remote", "-q", url], m.root, env);
  const ok = await run(`${m.host.address}/acme/shop.git`);
  expect(ok.code).toBe(0);
  expect(ok.err).not.toContain(TOKEN);
  // Another repo at the same host has no token kept: nothing is offered for it.
  const before = m.host.offered.length;
  expect((await run(`${m.host.address}/acme/other.git`)).code).not.toBe(0);
  expect(m.host.offered.slice(before)).toEqual([]);
  expect((await run(`${m.elsewhere.address}/other/lib.git`)).code).not.toBe(0);
  expect(m.elsewhere.offered).toEqual([]);
});

test("the node keeps FLEETD_GIT_TOKEN as an order's variable only as a token of these hosts, exports it, and masks it", async () => {
  const home = tmp();
  const bytes = (s: string) => new TextEncoder().encode(s);
  await deliverOrderVar(home, "p1", "W7", GIT_TOKEN_ENV, bytes(TOKEN));
  expect(readFileSync(orderScriptPath(home, "p1", "W7")!, "utf8")).toBe(`export ${GIT_TOKEN_ENV}='${TOKEN}'\n`);
  expect(orderVarsForSpawn(home, "p1", "W7").vars).toEqual([[GIT_TOKEN_ENV, TOKEN]]);
  const shown = loadSessionMasker(home, "p1", "W7").text(`remote: bad credentials for x-access-token:${TOKEN}`);
  expect(shown).not.toContain(TOKEN);
  // Anything else under that name is refused, in words that hold no value; fleetd's other names stay its own.
  for (const not of ["ghs_a_github_token", "anything else"]) {
    let said = "";
    try {
      await deliverOrderVar(home, "p1", "W7", GIT_TOKEN_ENV, bytes(not));
    } catch (error) {
      said = (error as Error).message;
    }
    expect(said).toBe("FLEETD_GIT_TOKEN takes only a GitCafe or Origin installation token");
  }
  await expect(deliverOrderVar(home, "p1", "W7", "FLEETD_NODE_SOCK", bytes(TOKEN))).rejects.toThrow("FLEETD_NODE_SOCK is reserved for fleetd itself: an order can't set it");
  expect(orderVarsForSpawn(home, "p1", "W7").vars).toEqual([[GIT_TOKEN_ENV, TOKEN]]);
});

test("a PR's worktree on these hosts takes the branch at the head the workspace named, as they publish no PR ref", async () => {
  const root = tmp();
  const origin = bare(root, "shop.git");
  const repo = join(root, "checkout");
  sh(root, `git -c protocol.file.allow=always clone -q '${origin}' checkout`);
  // The PR's branch moves on the host after the checkout was cloned: its head is not here yet.
  const work = join(root, "writer");
  sh(root, `git clone -q '${origin}' writer`);
  sh(work, "git checkout -q -b fleetd/T2-fix && echo fix > fix.txt && git add -A && git commit -qm fix && git push -q origin fleetd/T2-fix");
  const head = sh(work, "git rev-parse HEAD");
  // The remote is the repo's address on GitCafe; where git connects is this machine's stand-in.
  sh(repo, `git remote set-url origin https://git.cafe/acme/shop.git && git config url.file://${origin}.insteadOf https://git.cafe/acme/shop.git`);
  const url = "https://git.cafe/acme/shop/pull/7";
  expect(sh(repo, `git cat-file -t ${head} 2>/dev/null || echo none`)).toBe("none");
  expect(await prHead(repo, url, undefined, head)).toBe(head);
  // Nothing of the person's moved: no ref, no FETCH_HEAD.
  expect(sh(repo, "git for-each-ref --format='%(refname)'").split("\n")).toEqual(["refs/heads/main", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  expect(existsSync(join(repo, ".git/FETCH_HEAD"))).toBe(false);
  // With no head named, or one no branch is at, it says so rather than guess.
  await expect(prHead(repo, url)).rejects.toThrow("GitCafe publishes no ref for PR 7, and the workspace named no head commit for it");
  await expect(prHead(repo, url, undefined, "a".repeat(40))).rejects.toThrow("no branch of origin is at PR 7's head aaaaaaaaaaaa");
  // Origin's PR pages sit at another address than its clones: the same repo.
  sh(repo, `git remote set-url origin https://origin.cursor.com/acme/shop.git && git config url.file://${origin}.insteadOf https://origin.cursor.com/acme/shop.git`);
  expect(await prHead(repo, "https://cursor.com/codebase/acme/shop/pull/7", undefined, head)).toBe(head);
  await expect(prHead(repo, "https://cursor.com/codebase/acme/elsewhere/pull/7", undefined, head)).rejects.toThrow("no remote is origin.cursor.com/acme/elsewhere");
  // A change with no pull request has no ref on GitHub either: its branch is where its head is.
  sh(repo, `git remote set-url origin https://github.com/Acme/Shop.git && git config url.file://${origin}.insteadOf https://github.com/Acme/Shop.git`);
  // Ordinary GitHub PRs still use the published ref even if the workspace names a different head.
  sh(work, "git push -q origin main:refs/pull/12/head");
  expect(await prHead(repo, prUrl("acme/shop", 12), undefined, head)).toBe(sh(work, "git rev-parse main"));
  expect(await prHead(repo, prUrl("acme/shop", ownNumber(12)), undefined, head)).toBe(head);
  await expect(prHead(repo, prUrl("acme/shop", ownNumber(12)), undefined, "a".repeat(40))).rejects.toThrow("no branch of origin is at C12's head aaaaaaaaaaaa");
});

test("a box of fleetd's computers gives git each host's helper for its own address, with no token in its config", async () => {
  const root = tmp();
  const home = join(root, "box-home");
  mkdirSync(home);
  const origin = bare(root, "shop.git");
  const cwd = join(root, "checkout");
  sh(root, `git -c protocol.file.allow=always clone -q '${origin}' checkout`);
  const env = { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", [GIT_TOKEN_ENV]: TOKEN };
  /** A box on this machine: its commands run here, its files under a root of its own. */
  const box: BoxFs = {
    async run(r): Promise<RunOutcome> {
      const p = Bun.spawnSync(r.argv, { cwd: r.cwd, env: { ...(r.env as Record<string, string>), ...CLEAN } });
      return { exitCode: p.exitCode, outputTail: p.stdout.toString() + p.stderr.toString(), timedOut: false };
    },
    async write(path, bytes) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
    },
    async read(path) {
      return new Uint8Array(readFileSync(path));
    },
  };
  await syncIn(box, { cwd, session: "s1", env, root: join(root, "box") });
  const config = readFileSync(join(home, ".gitconfig"), "utf8");
  expect(config).toContain('[credential "https://git.cafe"]');
  expect(config).toContain('[credential "https://origin.cursor.com"]');
  expect(config).toContain('[credential "https://github.com"]');
  expect(config).not.toContain("gct_stand");
  // What the box's git answers a host with, asked as git asks its helpers.
  const fill = (host: string, token: string) => {
    const r = Bun.spawnSync(["git", "credential", "fill"], {
      cwd: root,
      env: { HOME: home, PATH: process.env.PATH ?? "", ...CLEAN, GIT_ASKPASS: "/bin/false", [GIT_TOKEN_ENV]: token },
      stdin: Buffer.from(`protocol=https\nhost=${host}\n\n`),
      stdout: "pipe",
      stderr: "pipe",
    });
    return r.exitCode === 0 ? r.stdout.toString() : "";
  };
  expect(fill("git.cafe", TOKEN)).toContain(`username=${LOGINS.gitcafe.user}\npassword=${TOKEN}\n`);
  expect(fill("origin.cursor.com", "oit_standin0token1of2origin")).toContain("password=oit_standin0token1of2origin\n");
  // Never the other host's token, and never another site.
  expect(fill("origin.cursor.com", TOKEN)).toBe("");
  expect(fill("git.cafe", "oit_standin0token1of2origin")).toBe("");
  for (const host of ["git.cafe.example.com", "example.com", "git.cafe:8443", "gist.github.com"]) expect(fill(host, TOKEN)).toBe("");
});

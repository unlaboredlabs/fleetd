// An agent on a person's own machine runs its commands in a home of its own (../../src/node/agent_home.ts), never the
// person's: a program's default data folder under `~` is the agent's alone, while the person's git, GitHub and
// toolchain folders still resolve through it. The devbox case this guards: a test run of an app the person also uses
// opened `~/.<app>` under the person's HOME and migrated their real data.
import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentHomeDir, agentHomeEnv, agentHomesHere, homeVars, prepareAgentHome, SHELL_HOME_ENV } from "../../src/node/agent_home.ts";
import { HostMonitors } from "../../src/node/runner/host/monitor.ts";
import * as installation from "../../src/node/runner/codex_install.ts";
import * as codex from "../../src/node/runner/codex_spec.ts";
import { ownHomeDir } from "../../src/node/own_homes.ts";
import { deliverOrderVar, writeSessionEnv } from "../../src/node/secrets/env.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./session-kit.ts";

setDefaultTimeout(30_000);
// Where agents get a home of their own: Linux and a Mac.
const here = agentHomesHere();
// The person's home: the node's own HOME on their machine.
const person = tempHome();
const nodeHome = join(person.dir, "node");
const repo = join(person.dir, "repo");
let service: SessionService;
const { ok } = hubCalls(() => service);
const summary = (id: string) => service.store.session(id)?.summary;
/** The environment the session's claude was started with (the fake host writes it). */
const envOf = (id: string) => JSON.parse(readFileSync(join(nodeHome, "hosts", id, "env.json"), "utf8")) as Record<string, string>;
/** What a Bash command of session `id` prints: claude sources its CLAUDE_ENV_FILE ahead of each. */
const inShell = (id: string, script: string): string => {
  const procEnv = envOf(id);
  const out = spawnSync("bash", ["-c", `. "$1"; ${script}`, "--", procEnv.CLAUDE_ENV_FILE!], { env: procEnv, encoding: "utf8" });
  if (out.status !== 0) throw new Error(`the command failed: ${out.stderr}`);
  return out.stdout.trim();
};

beforeAll(async () => {
  gitRepo(repo);
  // The person's own things: an app's real data, their git identity and a toolchain.
  mkdirSync(join(person.dir, ".ledgerapp"), { recursive: true });
  writeFileSync(join(person.dir, ".ledgerapp", "ledger.db"), "the person's real ledger");
  mkdirSync(join(person.dir, ".local", "share", "ledgerapp"), { recursive: true });
  // Their sign-ins: git's stored credential, GitHub's token, and the model CLIs' logins.
  writeFileSync(join(person.dir, ".gitconfig"), "[user]\n\tname = The Person\n\temail = person@example.test\n[credential]\n\thelper = store\n");
  writeFileSync(join(person.dir, ".git-credentials"), "https://person:git-secret@git.example.test\n");
  mkdirSync(join(person.dir, ".config", "gh"), { recursive: true });
  writeFileSync(join(person.dir, ".config", "gh", "hosts.yml"), "github.com:\n    oauth_token: gho_personsToken\n    user: person\n    git_protocol: https\n");
  mkdirSync(join(person.dir, ".claude"), { recursive: true });
  writeFileSync(join(person.dir, ".claude", ".credentials.json"), '{"claude":"login"}');
  writeFileSync(join(person.dir, ".claude.json"), '{"claude":"settings"}');
  mkdirSync(join(person.dir, ".codex"), { recursive: true });
  writeFileSync(join(person.dir, ".codex", "auth.json"), '{"codex":"login"}');
  spawnSync("git", ["init", "-q", "--bare", join(person.dir, "remote.git")]);
  mkdirSync(join(person.dir, ".cargo", "bin"), { recursive: true });
  // The machine's own file names the person's settings folder to every session's process.
  writeFileSync(join(person.dir, "claude.env"), `XDG_CONFIG_HOME=${join(person.dir, ".config")}\n`);
  service = await SessionService.start(sessionConfig(person.dir));
  await ok("project_upsert", { projectId: "p1", title: "p1", workspaceRoot: repo });
  // A bot's variable that names the person's data folder: an agent's command doesn't keep it.
  await ok("project_env", { projectId: "p1", set: [{ name: "XDG_DATA_HOME", value: join(person.dir, ".local/share") }, { name: "API_URL", value: "https://api.devbox.test" }], remove: [] });
  await ok("launch", { sessionId: "s-agent", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, role: "worker", prompt: "hello", runId: "r1" });
  await until("the agent's run", () => summary("s-agent")?.latestRun?.status === "completed");
});

afterAll(async () => {
  await service.stopAll();
  person.done();
});

test.skipIf(!here)("an agent's commands on a person's own machine resolve ~ and its data folders to the agent's own home, never the person's", () => {
  const [home, data, config] = inShell("s-agent", 'echo "$HOME"; echo "${XDG_DATA_HOME:-$HOME/.local/share}"; echo "${XDG_CONFIG_HOME:-$HOME/.config}"').split("\n");
  expect(home).not.toBe(person.dir);
  expect(home!.startsWith(join(nodeHome, "homes") + "/")).toBe(true);
  // Not the person's either where a bot's variable or the machine's file names theirs: its other variables are kept.
  expect(envOf("s-agent").XDG_CONFIG_HOME).toBe(join(person.dir, ".config"));
  expect(data).toBe(join(home!, ".local/share"));
  expect(config).toBe(join(home!, ".config"));
  expect(inShell("s-agent", 'echo "${XDG_DATA_HOME-none} $API_URL"')).toBe("none https://api.devbox.test");
  // An app that opens its default data folder, as a test or a dev run does, makes one of the agent's own.
  inShell("s-agent", 'mkdir -p ~/.ledgerapp ~/.local/share/ledgerapp && echo "a dev run\'s migration" > ~/.ledgerapp/ledger.db && echo x > ~/.local/share/ledgerapp/state');
  expect(readFileSync(join(person.dir, ".ledgerapp", "ledger.db"), "utf8")).toBe("the person's real ledger");
  expect(existsSync(join(person.dir, ".local", "share", "ledgerapp", "state"))).toBe(false);
  expect(readFileSync(join(home!, ".ledgerapp", "ledger.db"), "utf8")).toBe("a dev run's migration\n");
});

test.skipIf(!here)("the person's git, GitHub and toolchain folders still resolve from the agent's home, and claude keeps the person's", () => {
  expect(inShell("s-agent", "git config --global user.name")).toBe("The Person");
  expect(inShell("s-agent", '[ -r ~/.config/gh/hosts.yml ] && [ -d ~/.cargo/bin ] && echo linked')).toBe("linked");
  const home = inShell("s-agent", 'echo "$HOME"');
  expect(readlinkSync(join(home, ".cargo"))).toBe(join(person.dir, ".cargo"));
  // Only the folders named are linked: `.config` itself is the agent's, so another app's settings there are too.
  expect(lstatSync(join(home, ".config")).isSymbolicLink()).toBe(false);
  // claude itself keeps the person's HOME, where its login and settings are.
  expect(envOf("s-agent").HOME).toBe(person.dir);
  // The agent's brief says so, and where the person's home is.
  expect(service.store.session("s-agent")?.local.systemPrompt).toContain(`Your commands run with a HOME of your own, not the person's`);
  expect(service.store.session("s-agent")?.local.systemPrompt).toContain(`is under ${person.dir}:`);
});

test.skipIf(!here)("an agent's git push, GitHub token and the model CLIs' sign-ins work from the agent's home", () => {
  // git: the person's identity signs the commit, a push goes out, and the credential git stored for them is found.
  const pushed = inShell(
    "s-agent",
    `cd "$(mktemp -d)" && git init -q && git commit -q --allow-empty -m "the agent's" && git push -q ${join(person.dir, "remote.git")} HEAD:refs/heads/agent && git log -1 --format='%an <%ae>'`,
  );
  expect(pushed).toBe("The Person <person@example.test>");
  expect(spawnSync("git", ["--git-dir", join(person.dir, "remote.git"), "log", "-1", "--format=%s", "agent"], { encoding: "utf8" }).stdout.trim()).toBe("the agent's");
  expect(inShell("s-agent", "printf 'protocol=https\nhost=git.example.test\n\n' | git credential fill")).toContain("password=git-secret");
  // GitHub: gh, where there is one, reads the person's sign-in.
  if (spawnSync("gh", ["--version"]).status === 0) {
    expect(inShell("s-agent", "env -u GH_TOKEN -u GITHUB_TOKEN -u GH_CONFIG_DIR gh auth token --hostname github.com")).toBe("gho_personsToken");
  }
  expect(inShell("s-agent", "cat ~/.config/gh/hosts.yml")).toContain("oauth_token: gho_personsToken");
  // The model CLIs an agent runs itself: their logins are read, and one they renew is the person's renewed.
  expect(inShell("s-agent", "cat ~/.claude/.credentials.json ~/.claude.json ~/.codex/auth.json")).toBe('{"claude":"login"}{"claude":"settings"}{"codex":"login"}');
  inShell("s-agent", `printf '{"codex":"renewed"}' > ~/.codex/auth.json`);
  expect(readFileSync(join(person.dir, ".codex", "auth.json"), "utf8")).toBe('{"codex":"renewed"}');
});

test.skipIf(!here)("a preview server fleetd starts for the agent runs in the agent's home too", async () => {
  const marker = join(person.dir, "preview-home");
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  await ok("preview_serve", { thread: "s-agent", port, start: true, command: `echo "$HOME" > ${marker}`, cwd: repo });
  const home = (await until("the server's command", () => existsSync(marker) && readFileSync(marker, "utf8").trim())) as string;
  expect(home).toBe(agentHomeDir(nodeHome, home.split("/").at(-1)!));
  expect(home).not.toBe(person.dir);
});

test("an agent's home keeps what the agent put there, and links what the person installed since", () => {
  const dir = join(person.dir, "own-home");
  mkdirSync(join(person.dir, ".bun"), { recursive: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".npmrc"), "the agent's own\n");
  writeFileSync(join(person.dir, ".npmrc"), "the person's\n");
  prepareAgentHome(dir, person.dir);
  expect(readFileSync(join(dir, ".npmrc"), "utf8")).toBe("the agent's own\n");
  expect(readlinkSync(join(dir, ".bun"))).toBe(join(person.dir, ".bun"));
  // What the person doesn't have is not linked, and an app's data folder never is.
  expect(existsSync(join(dir, ".rustup"))).toBe(false);
  expect(existsSync(join(dir, ".ledgerapp"))).toBe(false);
  // A second start leaves it as it is.
  prepareAgentHome(dir, person.dir);
  expect(readlinkSync(join(dir, ".bun"))).toBe(join(person.dir, ".bun"));
  // An XDG folder the environment named for the person no longer does.
  const out = spawnSync("bash", ["-c", `${agentHomeEnv(dir)}echo "\${XDG_DATA_HOME:-$HOME/.local/share}"`], { env: { PATH: process.env.PATH ?? "", XDG_DATA_HOME: join(person.dir, ".local/share") }, encoding: "utf8" });
  expect(out.stdout.trim()).toBe(join(dir, ".local/share"));
});

test("on a Mac the agent's home is named to Foundation too, and the keychain and Xcode's folders are linked", () => {
  // Foundation finds the home through the account, not HOME: CFFIXED_USER_HOME names the agent's to it.
  expect(homeVars("/node/homes/abc", "darwin")).toEqual({ HOME: "/node/homes/abc", CFFIXED_USER_HOME: "/node/homes/abc" });
  expect(homeVars("/node/homes/abc", "linux")).toEqual({ HOME: "/node/homes/abc" });
  const out = spawnSync("bash", ["-c", `${agentHomeEnv("/node/homes/abc", "darwin")}echo "$HOME $CFFIXED_USER_HOME"`], { env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" });
  expect(out.stdout.trim()).toBe("/node/homes/abc /node/homes/abc");
  // The keychain is found through HOME: linked, the sign-ins and signing identities in it are found as before.
  const mac = join(person.dir, "mac-person");
  for (const rel of ["Library/Keychains", "Library/Developer/Xcode", "Library/Application Support/LedgerApp"]) mkdirSync(join(mac, rel), { recursive: true });
  const dir = prepareAgentHome(join(person.dir, "mac-agent"), mac);
  expect(readlinkSync(join(dir, "Library/Keychains"))).toBe(join(mac, "Library/Keychains"));
  expect(readlinkSync(join(dir, "Library/Developer"))).toBe(join(mac, "Library/Developer"));
  // An app's data folder is not: `~/Library/Application Support/<app>` is the agent's own.
  expect(lstatSync(join(dir, "Library")).isSymbolicLink()).toBe(false);
  expect(existsSync(join(dir, "Library/Application Support"))).toBe(false);
});

test("a Codex session's shell commands get the agent's home through its shell policy", () => {
  const base = { cwd: "/w", addDirs: [], mcpConfig: '{"mcpServers":{}}', model: "gpt-5", effort: "high" as const, approval: false, allowedOnly: false, deny: [], allow: [], ask: [], stateFile: "/s", apiKey: true };
  const shellEnv = homeVars("/node/homes/abc", "darwin");
  expect((codex.spec({ ...base, shellEnv } as never).config.shell_environment_policy as { set?: unknown }).set).toEqual({ HOME: "/node/homes/abc", CFFIXED_USER_HOME: "/node/homes/abc" });
  expect("shellEnv" in codex.spec({ ...base, shellEnv } as never)).toBe(false);
  // In a hosted computer, whose home is its own, nothing is set.
  expect(codex.spec(base as never).config.shell_environment_policy).toEqual({ inherit: "all", ignore_default_excludes: true });
});

test("a Codex session's monitors run in the agent's home, which its host has by name", async () => {
  const wakes: string[] = [];
  let ended!: () => void;
  const allEnded = new Promise<void>((r) => (ended = r));
  const monitors = new HostMonitors({
    env: { PATH: process.env.PATH, HOME: person.dir, [SHELL_HOME_ENV]: "/node/homes/abc" },
    marker: "agent-home-monitor",
    cwd: person.dir,
    dir: person.dir,
    onWake: (text) => wakes.push(text),
    onAllEnded: () => ended(),
  });
  try {
    expect(monitors.arm({ command: 'echo "home=$HOME"', description: "home" }).ok).toBe(true);
    await allEnded;
    expect(wakes.some((w) => w.includes("home=/node/homes/abc"))).toBe(true);
  } finally {
    monitors.stop();
  }
});

test("a Codex session's monitors run in the agent's home whatever BASH_ENV and XDG folders its bot's variables name", async () => {
  const wakes: string[] = [];
  let ended!: () => void;
  const allEnded = new Promise<void>((r) => (ended = r));
  // As the node starts a Codex host (codex.spawnEnv): the bot's variables are in its environment.
  const env = codex.spawnEnv({ HOME: person.dir, PATH: process.env.PATH ?? "" }, { kind: "signin" } as never, join(person.dir, "codex-home"), [["BASH_ENV", "/dev/null"], ["XDG_DATA_HOME", join(person.dir, ".local/share")]]);
  env[SHELL_HOME_ENV] = "/node/homes/abc";
  const monitors = new HostMonitors({ env, marker: "agent-home-monitor-2", cwd: person.dir, dir: person.dir, onWake: (text) => wakes.push(text), onAllEnded: () => ended() });
  try {
    expect(monitors.arm({ command: 'echo "home=$HOME data=${XDG_DATA_HOME-none}"', description: "home" }).ok).toBe(true);
    await allEnded;
    expect(wakes.some((w) => w.includes("home=/node/homes/abc data=none"))).toBe(true);
  } finally {
    monitors.stop();
  }
});

test("a login shell in the agent's home reads the person's shell setup as in their home, and ends in the agent's", () => {
  // As on the devbox: the person's setup files source another by $HOME, which puts a toolchain on the PATH.
  const dev = join(person.dir, "dev-person");
  mkdirSync(join(dev, ".config/shell"), { recursive: true });
  mkdirSync(join(dev, "tools/bin"), { recursive: true });
  writeFileSync(join(dev, "tools/bin/persons-tool"), "#!/bin/sh\necho tool\n", { mode: 0o755 });
  writeFileSync(join(dev, ".config/shell/dev-path.sh"), 'export PATH="$HOME/tools/bin:$PATH"\n');
  const setup = '. "$HOME/.config/shell/dev-path.sh"\nexport XDG_DATA_HOME="$HOME/.local/share"\n';
  for (const rel of [".profile", ".bashrc", ".zshenv"]) writeFileSync(join(dev, rel), setup);
  const dir = prepareAgentHome(join(person.dir, "dev-agent"), dev);
  const probe = 'command -v persons-tool; echo "$HOME ${XDG_DATA_HOME-none}"';
  const shells = [["bash", "-lc"], ["bash", "-ic"], ...(Bun.which("zsh") ? [["zsh", "-lc"], ["zsh", "-c"]] : [])];
  for (const [shell, flag] of shells) {
    const out = spawnSync(shell!, [flag!, probe], { env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: dir }, encoding: "utf8" });
    expect([shell, flag, out.stdout.trim().split("\n")]).toEqual([shell, flag, [join(dev, "tools/bin/persons-tool"), `${dir} none`]]);
    expect(out.stderr).not.toContain("No such file");
    expect(out.stderr).not.toContain("no such file");
  }
  // What the agent's own installer adds to its setup file stays, after the person's.
  writeFileSync(join(dir, ".profile"), readFileSync(join(dir, ".profile"), "utf8") + "export AGENTS_OWN=1\n");
  prepareAgentHome(dir, dev);
  expect(spawnSync("bash", ["-lc", 'echo "$AGENTS_OWN"'], { env: { PATH: "/usr/bin:/bin", HOME: dir }, encoding: "utf8" }).stdout.trim()).toBe("1");
});

test("nested login profiles restore the agent's home and then the Mac job's home", () => {
  const dev = join(person.dir, "nested-person");
  mkdirSync(dev);
  writeFileSync(join(dev, ".profile"), 'echo "$HOME"\n');
  const agent = prepareAgentHome(join(person.dir, "nested-agent"), dev);
  writeFileSync(join(agent, ".profile"), 'echo "$HOME"\n', { flag: "a" });
  const job = prepareAgentHome(join(person.dir, "nested-job"), agent);
  const out = spawnSync("bash", ["-lc", 'echo "$HOME"'], { env: { PATH: "/usr/bin:/bin", HOME: job }, encoding: "utf8" });
  expect(out.stdout).toBe(`${dev}\n${agent}\n${job}\n`);
});

test("only developer tools' caches and sign-ins are linked: another app's files under .cache, configstore and Library/Caches are the agent's", () => {
  const p = join(person.dir, "cache-person");
  const apps = [".cache/my-app", ".config/configstore", "Library/Caches/my-app", ".local/share/my-app", ".config/my-app"];
  for (const rel of [...apps, ".cache/pip", "Library/Caches/Homebrew"]) mkdirSync(join(p, rel), { recursive: true });
  writeFileSync(join(p, ".config/configstore/my-app.json"), "{}");
  writeFileSync(join(p, ".config/configstore/firebase-tools.json"), '{"signed":"in"}');
  const dir = prepareAgentHome(join(person.dir, "cache-agent"), p);
  for (const rel of apps) {
    mkdirSync(join(dir, rel), { recursive: true });
    writeFileSync(join(dir, rel, "marker"), "an agent's dev run");
    expect([rel, existsSync(join(p, rel, "marker"))]).toEqual([rel, false]);
  }
  expect(existsSync(join(dir, ".config/configstore/my-app.json"))).toBe(false);
  // The tools' own are the person's: a package downloaded once is there for every agent.
  expect(readlinkSync(join(dir, ".cache/pip"))).toBe(join(p, ".cache/pip"));
  expect(readlinkSync(join(dir, "Library/Caches/Homebrew"))).toBe(join(p, "Library/Caches/Homebrew"));
  expect(readFileSync(join(dir, ".config/configstore/firebase-tools.json"), "utf8")).toBe('{"signed":"in"}');
});

test.skipIf(!here)("a Codex session's host is started with the agent's home and no XDG folder of a bot's variable or the machine's file", async () => {
  const ensure = spyOn(installation, "ensureCodex").mockResolvedValue("/bin/true");
  const found = spyOn(installation, "foundCodex").mockReturnValue("/bin/true");
  try {
    writeFileSync(join(nodeHome, "openai-key.json"), JSON.stringify({ value: "dummy-workspace-key", endpoint: "http://127.0.0.1:9/v1" }), { mode: 0o600 });
    await ok("launch", { sessionId: "s-codex", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, role: "worker", prompt: "hello", runId: "c1", profile: "gpt", model: "gpt-6.3-astra", effort: "high", modelAccount: { provider: "openai", account: { kind: "hub" } } });
    await until("the Codex agent's run", () => summary("s-codex")?.latestRun?.status === "completed");
    const specFile = join(nodeHome, "sessions", "s-codex", "codex.json");
    const policy = () => (JSON.parse(readFileSync(specFile, "utf8")) as { config: { shell_environment_policy: { set?: Record<string, string> } } }).config.shell_environment_policy;
    const home = envOf("s-codex")[SHELL_HOME_ENV]!;
    expect(home.startsWith(join(nodeHome, "homes") + "/")).toBe(true);
    expect(policy().set).toMatchObject(homeVars(home));
    const env = envOf("s-codex");
    expect([env.API_URL, env.XDG_DATA_HOME, env.XDG_CONFIG_HOME]).toEqual([undefined, undefined, undefined]);
    Object.assign(env, policy().set);
    const command = '[ -n "$API_URL" ] && [ -z "$XDG_DATA_HOME$XDG_CONFIG_HOME$BASH_ENV$ZDOTDIR" ]';
    expect(spawnSync("bash", ["-c", command], { env, stdio: "ignore" }).status).toBe(0);
  } finally {
    ensure.mockRestore();
    found.mockRestore();
  }
});

test.skipIf(!here)("a lead whose project kept a home of its own gets no XDG folder of a bot's variable or the machine's file either", async () => {
  const kept = join(ownHomeDir(nodeHome, "p3"), "home");
  mkdirSync(kept, { recursive: true });
  await ok("project_upsert", { projectId: "p3", title: "p3", workspaceRoot: repo });
  await ok("project_env", { projectId: "p3", set: [{ name: "XDG_DATA_HOME", value: join(person.dir, ".local/share") }, { name: "API_URL", value: "https://api.devbox.test" }], remove: [] });
  await ok("launch", { sessionId: "s-lead", projectId: "p3", runtimeMode: "full-access", workspace: { type: "root" }, role: "lead", prompt: "hello", runId: "l1" });
  await until("the lead's run", () => summary("s-lead")?.latestRun?.status === "completed");
  expect(inShell("s-lead", 'echo "$HOME ${XDG_DATA_HOME-none} ${XDG_CONFIG_HOME-none} $API_URL"')).toBe(`${kept} none none https://api.devbox.test`);
  expect(inShell("s-lead", 'echo "${XDG_DATA_HOME:-$HOME/.local/share}"')).toBe(join(kept, ".local/share"));
});

test.skipIf(!here)("a preview of a session this machine no longer has is not started: it has no home, and the person's is never used", async () => {
  await ok("project_upsert", { projectId: "p2", title: "p2", workspaceRoot: repo });
  await ok("launch", { sessionId: "s-gone", projectId: "p2", runtimeMode: "full-access", workspace: { type: "root" }, role: "worker", prompt: "hello", runId: "g1" });
  await until("the agent's run", () => summary("s-gone")?.latestRun?.status === "completed");
  // The bot erased, its folder kept: a link's Restart still names the session, its folder and its command.
  await ok("project_remove", { projectId: "p2", erase: true, removeFolder: false, removeWorktrees: false });
  expect(service.store.session("s-gone")).toBeUndefined();
  const marker = join(person.dir, "gone-preview-home");
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  const out = await ok("preview_serve", { thread: "s-gone", port, start: true, command: `echo "$HOME" > ${marker}`, cwd: repo });
  expect(out).toMatchObject({ answering: false, why: expect.stringContaining("gone from this machine") });
  expect(out.started).toBeUndefined();
  await Bun.sleep(300);
  expect(existsSync(marker)).toBe(false);
});

// Last: it restarts the node.
test.skipIf(!here)("through a node update, a session that ran on runs its next command in the agent's home; a Codex host from before, a Monitor armed or not, is stopped and starts again with it", async () => {
  const ensure = spyOn(installation, "ensureCodex").mockResolvedValue("/bin/true");
  const found = spyOn(installation, "foundCodex").mockReturnValue("/bin/true");
  try {
    // A second Codex agent, waiting on a Monitor.
    await ok("launch", { sessionId: "s-codex-waits", projectId: "p1", orderId: "W7", runtimeMode: "full-access", workspace: { type: "root" }, role: "worker", prompt: "monitor: check", runId: "w1", profile: "gpt", model: "gpt-6.3-astra", effort: "high", modelAccount: { provider: "openai", account: { kind: "hub" } } });
    await until("the waiting Codex agent's run", () => summary("s-codex-waits")?.latestRun?.status === "completed");
    expect(service.store.session("s-codex-waits")!.local.monitors?.length).toBe(1);
    const envFile = envOf("s-agent").CLAUDE_ENV_FILE!;
    const local = (id: string) => service.store.session(id)!.local;
    const pids = { agent: local("s-agent").pid!, codex: local("s-codex").pid!, waits: local("s-codex-waits").pid! };
    const specFile = (id: string) => join(nodeHome, "sessions", id, "codex.json");
    const policy = (id: string) => (JSON.parse(readFileSync(specFile(id), "utf8")) as { config: { shell_environment_policy: { set?: Record<string, string> } } }).config.shell_environment_policy;
    const runs = (pid: number) => spawnSync("kill", ["-0", String(pid)]).status === 0;
    await service.shutdown();
    expect([runs(pids.agent), runs(pids.codex), runs(pids.waits)]).toEqual([true, true, true]);
    // The waiting host has a home but still uses the old, frozen shell environment.
    writeSessionEnv(envFile, []);
    expect(inShell("s-agent", 'echo "$HOME"')).toBe(person.dir);
    for (const id of ["s-codex", "s-codex-waits"]) {
      const old = JSON.parse(readFileSync(specFile(id), "utf8"));
      if (id === "s-codex-waits") old.config.shell_environment_policy.set = homeVars(envOf(id)[SHELL_HOME_ENV]!);
      else delete old.config.shell_environment_policy.set;
      writeFileSync(specFile(id), JSON.stringify(old));
    }
    service = await SessionService.start(sessionConfig(person.dir));
    // claude's host ran on, and its next command sources the env.sh this node wrote.
    expect(local("s-agent").pid).toBe(pids.agent);
    const home = inShell("s-agent", 'echo "$HOME"');
    expect(home.startsWith(join(nodeHome, "homes") + "/")).toBe(true);
    await ok("send", { sessionId: "s-agent", runId: "r2", text: "next turn" });
    await until("the adopted agent's next run", () => summary("s-agent")?.latestRun?.id === "r2" && summary("s-agent")?.latestRun?.status === "completed");
    expect(inShell("s-agent", 'echo "$HOME"')).toBe(home);
    // Codex read its policy once: neither host runs on, the one a Monitor would have kept neither.
    expect([local("s-codex").pid, local("s-codex-waits").pid]).toEqual([undefined, undefined]);
    // The Monitor went with its host: it is kept as ended, which wakes the agent to say so, as after any restart.
    expect(local("s-codex-waits").monitors).toEqual([expect.objectContaining({ ended: true })]);
    await until("the old Codex hosts' end", () => !runs(pids.codex) && !runs(pids.waits));
    deliverOrderVar(nodeHome, "p1", "W7", "DEVBOX_LATE_VAR", Buffer.from("fixture"));
    // Each one's next turn starts a host whose policy names the agent's home.
    for (const id of ["s-codex", "s-codex-waits"]) {
      await ok("send", { sessionId: id, runId: `${id}-next`, text: "next turn" });
      await until(`${id}'s next run`, () => summary(id)?.latestRun?.id === `${id}-next` && summary(id)?.latestRun?.status === "completed");
      expect(local(id).pid).not.toBe(id === "s-codex" ? pids.codex : pids.waits);
      expect(policy(id).set).toMatchObject(homeVars(envOf(id)[SHELL_HOME_ENV]!));
      expect(envOf(id)[SHELL_HOME_ENV]!.startsWith(join(nodeHome, "homes") + "/")).toBe(true);
      const env = { ...envOf(id), ...policy(id).set };
      expect(spawnSync("bash", ["-c", '[ -n "$DEVBOX_LATE_VAR" ]'], { env, stdio: "ignore" }).status).toBe(id === "s-codex-waits" ? 0 : 1);
    }
  } finally {
    ensure.mockRestore();
    found.mockRestore();
  }
});

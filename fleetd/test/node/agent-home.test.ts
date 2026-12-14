// An agent on a person's own machine runs its commands in a home of its own (../../src/node/agent_home.ts), never the
// person's: a program's default data folder under `~` is the agent's alone, while the person's git, GitHub and
// toolchain folders still resolve through it. The devbox case this guards: a test run of an app the person also uses
// opened `~/.<app>` under the person's HOME and migrated their real data.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentHomeDir, agentHomeEnv, agentHomesHere, homeVars, prepareAgentHome, SHELL_HOME_ENV } from "../../src/node/agent_home.ts";
import { HostMonitors } from "../../src/node/runner/host/monitor.ts";
import * as codex from "../../src/node/runner/codex_spec.ts";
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
  service = await SessionService.start(sessionConfig(person.dir));
  await ok("project_upsert", { projectId: "p1", title: "p1", workspaceRoot: repo });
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
  expect(data).toBe(join(home!, ".local/share"));
  expect(config).toBe(join(home!, ".config"));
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

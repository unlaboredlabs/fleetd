// The node's calls outside sessions, and what a session's start takes from them, over the session service and the
// fake session host: MCP servers' secrets, their Test over stdio, HTTP and SSE, and their place in a session's
// `--mcp-config`; skills listed and given as a plugin; a session on a Claude account; the landed log; a clone with its
// progress; `gh repo list` through a stand-in gh; an agent's image; a project's sign-ins forgotten.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import * as leadOnly from "../../src/node/lead_only.ts";
import { downloadsDir } from "../../src/node/browser/downloads.ts";
import { deliverOrderVar } from "../../src/node/secrets/env.ts";
import { inOrder } from "../../src/node/secrets/files.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import type { NodeFrame } from "../../src/node/wire.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sealer, sessionConfig, until as waitFor } from "./session-kit.ts";

const home = tempHome();
const nodeHome = join(home.dir, "node");
const repo = join(home.dir, "repo");
const boxKey = loadOrCreateBoxKey(nodeHome);
const sealed = sealer(boxKey);
const frames: NodeFrame[] = [];
let service: SessionService;
const { call, ok } = hubCalls(() => service);
const gitIn = (dir: string, ...args: string[]) => {
  const out = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
  if (out.status !== 0) throw new Error(out.stderr);
  return out.stdout.trim();
};
const put = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};
const until = <T>(what: string, fn: () => T | undefined, ms = 5000) => waitFor(what, fn, ms);
const TOKEN = "s3cret-token-value";

beforeAll(async () => {
  mkdirSync(repo, { recursive: true });
  gitIn(repo, "init", "-q", "-b", "main");
  gitIn(repo, "commit", "-q", "--allow-empty", "-m", "init");
  // The node's host: records each start's argv and environment, then plays the fake session host.
  const host = join(home.dir, "host.sh");
  writeFileSync(host, `#!/bin/sh\nprintf '%s\\n' "$@" > "$2.argv"\nenv > "$2.env"\nexec "${join(import.meta.dir, "fake-host.sh")}" "$@"\n`);
  chmodSync(host, 0o755);
  service = await SessionService.start({
    home: nodeHome,
    claudeEnv: join(home.dir, "claude.env"),
    baseEnv: { HOME: home.dir, PATH: process.env.PATH ?? "/usr/bin:/bin", BUN_BIN: process.execPath, ANTHROPIC_API_KEY: "machine-key" },
    claudeBin: "/bin/true",
    fleetd: [host],
    boxKey,
  });
  service.attach((f) => frames.push(f));
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
});

afterAll(async () => {
  await service.stopAll();
  home.done();
});

/** A stdio MCP server as a shell script: answers initialize and tools/list once its TOKEN is right, else says why on
 * stderr, printing the token, and exits (the Rust probe's test server). */
function script(): { type: "stdio"; command: string; args: string[] } {
  const init = JSON.stringify({ jsonrpc: "2.0", id: 0, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-mcp", version: "1.2.0" } } });
  const list = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: { tools: [{ name: "search", description: "Searches the docs.\nMore lines.", inputSchema: {}, annotations: { readOnlyHint: true } }, { name: "fetch", inputSchema: {} }] },
  });
  const path = join(home.dir, "fake-mcp");
  writeFileSync(
    path,
    `#!/bin/sh\nif [ "$TOKEN" != "${TOKEN}" ]; then echo "bad token: $TOKEN, want ${TOKEN}" >&2; exit 2; fi\n` +
      `echo 'starting' >&2\nread l\necho 'not json'\nprintf '%s\\n' '${init}'\nread l\nread l\nprintf '%s\\n' '${list}'\nread l\n`,
  );
  return { type: "stdio", command: "sh", args: [path] };
}
const server = (transport: Record<string, unknown>, values: Record<string, unknown>[] = [{ kind: "secret", name: "TOKEN" }]) => ({
  name: "fake",
  secrets: { kind: "global" },
  roles: { lead: true, writers: false, reviewers: false },
  transport,
  ...(transport.type === "stdio" ? { env: values } : { headers: values }),
});

test("an MCP server's secrets are kept sealed in the Rust node's file, kept or replaced all at once", async () => {
  const missing = await ok("mcp_test", { server: server(script()) });
  expect(missing).toEqual({ kind: "mcp_tested", tools: [], error: "this machine doesn't hold its TOKEN: save the server again" });
  const saved = await ok("mcp_secrets", { scope: { kind: "global" }, server: "fake", set: [{ field: "env", name: "TOKEN", sealed: sealed(TOKEN) }] });
  expect(saved.secrets).toEqual([{ field: "env", name: "TOKEN", fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) }]);
  const file = join(nodeHome, "mcp-secrets", "global.json");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ servers: { fake: { "env/TOKEN": { value: TOKEN } } } });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  // A header with a line break is refused, and nothing changes.
  const broken = await call("mcp_secrets", { scope: { kind: "global" }, server: "fake", set: [{ field: "header", name: "X", sealed: sealed("a\nb") }], keep: [] });
  expect(broken.result).toMatchObject({ err: { code: "invalid", message: "fake's header X holds a line break" } });
  expect(JSON.parse(readFileSync(file, "utf8")).servers.fake["env/TOKEN"].value).toBe(TOKEN);
  const keptOnly = await ok("mcp_secrets", { scope: { kind: "global" }, server: "fake", keep: [{ field: "env", name: "TOKEN" }] });
  expect(keptOnly.secrets).toEqual(saved.secrets);
  expect((await call("mcp_secrets", { scope: { kind: "project", projectId: "nope" }, server: "x" })).result).toMatchObject({ err: { code: "not_found" } });
});

test("a session gets its role's MCP servers, its skills as a plugin and its Claude account, all masked", async () => {
  put(join(repo, ".agents/skills/release/SKILL.md"), "---\nname: release\ndescription: agents copy\n---\n");
  put(join(repo, ".agents/skills/release/.cache/x"), "left out");
  put(join(repo, ".claude/skills/triage/SKILL.md"), "---\nname: triage\ndescription: >\n  Claude\n  copy.\n---\n");
  put(join(repo, ".claude/skills/Not_A_Name/SKILL.md"), "---\ndescription: skipped\n---\n");
  expect(await ok("skills_list", { projectId: "p1" })).toEqual({
    kind: "skills",
    skills: [
      { name: "release", origin: "repo_agents", description: "agents copy", path: ".agents/skills/release/SKILL.md" },
      { name: "triage", origin: "repo_claude", description: "Claude copy.", path: ".claude/skills/triage/SKILL.md" },
    ],
  });
  await ok("claude_account_secret", { account: { kind: "person", personId: "p_aaaaaaaa" }, set: { sealed: sealed("tok-alice-0123") } });
  await ok("mcp_secrets", { scope: { kind: "global" }, server: "fake", set: [{ field: "env", name: "TOKEN", sealed: sealed(TOKEN) }] });
  const fake = server(script());
  const writersOnly = { ...server(script()), name: "writers-only", roles: { lead: false, writers: true, reviewers: false } };
  const ownName = { ...server(script()), name: "fleetd" };
  await ok("launch", {
    sessionId: "s1",
    projectId: "p1",
    runtimeMode: "full-access",
    workspace: { type: "root" },
    prompt: `hello ${TOKEN} and tok-alice-0123`,
    runId: "r1",
    role: "lead",
    mcpRole: "lead",
    mcp: { userServers: false, servers: [fake, writersOnly, ownName] },
    skills: [
      { name: "triage", origin: "project", files: [{ path: "SKILL.md", text: "---\nname: triage\ndescription: bot copy\n---\n" }] },
      { name: "standup", origin: "global", files: [{ path: "SKILL.md", text: "---\nname: standup\ndescription: d\n---\n" }, { path: "../escape", text: "x" }] },
    ],
    claudeAccount: { kind: "person", personId: "p_aaaaaaaa" },
  });
  await until("the first run", () => service.store.session("s1")?.summary.latestRun?.status === "completed");
  const dir = join(nodeHome, "sessions", "s1");
  const config = JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8"));
  expect(Object.keys(config.mcpServers)).toEqual(["fake", "fleetd"]);
  const wrapper = join(dir, "mcp-run", "0.sh");
  expect(config.mcpServers.fake).toEqual({ type: "stdio", command: "/bin/sh", args: [wrapper], env: {} });
  expect(statSync(wrapper).mode & 0o777).toBe(0o600);
  expect(config.mcpServers.fleetd.args).toEqual(["agent-mcp", "--role", "lead"]);
  expect(statSync(join(dir, "mcp.json")).mode & 0o777).toBe(0o600);
  const argv = readFileSync(join(nodeHome, "hosts", "s1.argv"), "utf8").split("\n");
  expect(argv).toContain("--strict-mcp-config");
  expect(argv[argv.indexOf("--plugin-dir") + 1]).toBe(join(dir, "plugin"));
  const env = readFileSync(join(nodeHome, "hosts", "s1.env"), "utf8").split("\n");
  expect(env).toContain("CLAUDE_CODE_OAUTH_TOKEN=tok-alice-0123");
  expect(env.some((l) => l.startsWith("ANTHROPIC_API_KEY="))).toBe(false);
  expect(env).toContain(`FLEETD_SKILLS_DIR=${join(dir, "plugin", "skills")}`);
  // The repo's .agents copy wins over the rest; standup's bundle left its folder, so it is left out.
  expect(readFileSync(join(dir, "plugin/skills/release/SKILL.md"), "utf8")).toContain("agents copy");
  expect(existsSync(join(dir, "plugin/skills/release/.cache"))).toBe(false);
  expect(readFileSync(join(dir, "plugin/skills/triage/SKILL.md"), "utf8")).toContain("Claude");
  expect(existsSync(join(dir, "plugin/skills/standup"))).toBe(false);
  const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
  expect(settings.skillOverrides).toEqual({ release: "off", triage: "off" });
  // The fake host echoes the prompt: both secrets come back masked.
  expect(service.store.session("s1")?.summary.latestAssistantTail).toBe("ok: hello ***fake.TOKEN*** and ***CLAUDE_CODE_OAUTH_TOKEN***");
  // A send's servers and skills are kept for the next start.
  await ok("send", { sessionId: "s1", runId: "r2", text: "again", mcp: { userServers: true, servers: [] }, skills: [] });
  expect(JSON.parse(readFileSync(join(dir, "mcp-servers.json"), "utf8"))).toEqual({ role: "lead", config: { userServers: true, servers: [] } });
  expect(existsSync(join(dir, "hub-skills.json"))).toBe(false);
  await until("the second run", () => service.store.session("s1")?.summary.latestRun?.id === "r2" && service.store.session("s1")?.summary.latestRun?.status === "completed");
  // The agent runs on: a message that brings a skill reaches it once the skill is there, the next one after it, and
  // what the folder held can be read all the while.
  const bundle = (name: string) => ({ name, origin: "bot", files: [{ path: "SKILL.md", text: `# ${name}\n` }] });
  const skill = (name: string) => join(dir, "plugin", "skills", name, "SKILL.md");
  await ok("send", { sessionId: "s1", runId: "r3", text: "third", skills: [bundle("early")] });
  expect(existsSync(skill("early"))).toBe(true);
  const { promise, resolve: write } = Promise.withResolvers<void>();
  const held = inOrder(`${dir} skills`, () => promise);
  const order: string[] = [];
  const seen: boolean[] = [];
  const real = fsp.writeFile;
  const spy = spyOn(fsp, "writeFile").mockImplementation((async (...args: Parameters<typeof real>) => {
    seen.push(existsSync(skill("early")));
    return real(...args);
  }) as typeof real);
  try {
    const sent = [
      ok("send", { sessionId: "s1", runId: "r4", text: "fourth", skills: [bundle("early"), bundle("late")] }).then(() => order.push(`r4 ${existsSync(skill("late"))}`)),
      ok("send", { sessionId: "s1", runId: "r5", text: "fifth" }).then(() => order.push("r5")),
    ];
    write();
    await Promise.all([held, ...sent]);
  } finally {
    spy.mockRestore();
  }
  expect(order).toEqual(["r4 true", "r5"]);
  expect(seen.length).toBeGreaterThan(2);
  expect(seen).not.toContain(false);
  await ok("stop", { sessionId: "s1" });
});

test("a message that brings skills waits for them while its session starts, and through a node's stop", async () => {
  const own = tempHome();
  const dir = join(own.dir, "node", "sessions", "s1");
  const [gate, host] = [join(own.dir, "gate"), join(own.dir, "host.sh")];
  writeFileSync(host, `#!/bin/sh\nwhile [ ! -e "${gate}" ]; do sleep 0.02; done\nexec "${join(import.meta.dir, "fake-host.sh")}" "$@"\n`, { mode: 0o755 });
  gitRepo(join(own.dir, "repo"));
  const config = sessionConfig(own.dir, { fleetd: [host] });
  let node = await SessionService.start(config);
  const hub = hubCalls(() => node);
  const bundle = (name: string) => ({ name, origin: "bot", files: [{ path: "SKILL.md", text: `# ${name}\n` }] });
  const there = (name: string) => existsSync(join(dir, "plugin", "skills", name, "SKILL.md"));
  const runs = () => node.store.runs("s1").map((r) => `${r.id} ${r.status}`);
  // The disk is busy: nothing of the session's skills is written until `free()`.
  const busy = () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    void inOrder(`${dir} skills`, () => promise);
    return resolve;
  };
  let free = () => {};
  try {
    await hub.ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: join(own.dir, "repo") });
    await hub.ok("launch", { sessionId: "s1", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "brief", role: "lead", ahead: true, skills: [bundle("early")] });
    await until("its start's skills", () => there("early") || undefined);
    free = busy();
    const first = hub.ok("send", { sessionId: "s1", runId: "r1", text: "hang: first", skills: [bundle("late")] }).then(() => there("late"));
    const stopped = hub.ok("interrupt", { sessionId: "s1", runId: "r1" });
    writeFileSync(gate, "");
    await until("its process", () => node.places()["s1"]);
    expect(runs()).toEqual([]);
    free();
    expect(await first).toBe(true);
    // A stop that came after the message ends it, and the agent runs on.
    await stopped;
    expect(runs()).toEqual(["r1 interrupted"]);
    expect(node.places()["s1"]).toBe("local");

    // The node stops meanwhile: nothing says it took the message, so the next node takes it when the hub sends it again.
    free = busy();
    const message = { sessionId: "s1", runId: "r2", text: "important", skills: [bundle("last")] };
    const lost = hub.call("send", message);
    const stopping = node.shutdown();
    free();
    await stopping;
    expect((await lost).result).toMatchObject({ err: { code: "runner_unavailable" } });
    node = await SessionService.start(config);
    expect(runs()).toEqual(["r1 interrupted"]);
    await hub.ok("send", message);
    await until("the message", () => runs()[1] === "r2 completed" || undefined);
    expect(there("last")).toBe(true);
  } finally {
    free();
    writeFileSync(gate, "");
    await node.stopAll();
    own.done();
  }
});

test("mcp_test and session mcp.json pass bot and order variables to stdio servers without workspace model credentials", async () => {
  await ok("project_env", {
    projectId: "p1",
    set: [
      { name: "BOT_MCP_VAR", value: "from-bot" },
      { name: "DOLLAR_BOT", value: "${ANTHROPIC_API_KEY}/${CLAUDE_CODE_OAUTH_TOKEN}/${ANTHROPIC_AUTH_TOKEN}/${ANTHROPIC_BASE_URL}" },
      { name: "ANTHROPIC_API_KEY", sealed: sealed("bot-mcp-anthropic-key") },
    ],
    remove: [],
  });
  await deliverOrderVar(nodeHome, "p1", "W9", "GH_TOKEN", new TextEncoder().encode("ghs_mcp_order_token"));
  const envCheck = (wantKey: string, wantBotVar: string) => {
    const p = join(home.dir, `mcp-env-${wantKey || "global"}.sh`);
    const init = JSON.stringify({ jsonrpc: "2.0", id: 0, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "env-mcp", version: "1" } } });
    const list = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "ok" }] } });
    writeFileSync(
      p,
      `#!/bin/sh
if [ "\${ANTHROPIC_API_KEY:-}" != "${wantKey}" ] || [ "\${BOT_MCP_VAR:-}" != "${wantBotVar}" ]; then
  echo "got key=\${ANTHROPIC_API_KEY:-} bot=\${BOT_MCP_VAR:-}" >&2
  exit 2
fi
read l
printf '%s\\n' '${init}'
read l
read l
printf '%s\\n' '${list}'
read l
`,
    );
    return { type: "stdio" as const, command: "sh", args: [p] };
  };
  const dumpKeys = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "BOT_MCP_VAR",
    "DOLLAR_BOT",
    "DOLLAR_SRV",
    "GH_TOKEN",
    "TOKEN",
    "HOME",
    "BASH_ENV",
    "CLAUDE_ENV_FILE",
    "_FLEETD_SKIP_OWN_HOME",
  ];
  const dumpCode = `const keys = ${JSON.stringify(dumpKeys)}; console.log(JSON.stringify({ arg: process.argv[1] ?? null, env: Object.fromEntries(keys.map((k) => [k, Object.hasOwn(process.env, k) ? process.env[k] : null])) }));`;
  const runWrapped = (entry: { command: string; args: string[]; env: Record<string, string> }, inherited: Record<string, string>) => {
    const out = spawnSync(entry.command, entry.args, { env: { ...inherited, ...entry.env }, encoding: "utf8" });
    if (out.status !== 0) throw new Error(`wrapped stdio server failed (${out.status}): ${out.stderr}`);
    return JSON.parse(out.stdout.trim()) as { arg: string | null; env: Record<string, string | null> };
  };
  try {
    // Global mcp_test must never inherit the machine's ANTHROPIC_API_KEY ("machine-key" from baseEnv).
    const globalRes = await ok("mcp_test", { server: server(envCheck("", ""), []) });
    expect(globalRes.error).toBeUndefined();
    expect(globalRes.tools).toHaveLength(1);
    // Project mcp_test must strip the machine's key and give the bot's own ANTHROPIC_API_KEY and variables.
    const projRes = await ok("mcp_test", { projectId: "p1", server: server(envCheck("bot-mcp-anthropic-key", "from-bot"), []) });
    expect(projRes.error).toBeUndefined();
    expect(projRes.tools).toHaveLength(1);

    // Session mcp.json wraps configured stdio servers so Claude Code never expands `${VAR}` in env/args,
    // never leaks `~/.claude/settings.json` / `--settings` credentials, and leaves unset harness auth vars truly unset.
    const fake = server(
      { type: "stdio", command: process.execPath, args: ["-e", dumpCode, "${ANTHROPIC_API_KEY}"] },
      [
        { kind: "secret", name: "TOKEN" },
        { kind: "plain", name: "BOT_MCP_VAR", value: "from-server" },
        { kind: "plain", name: "DOLLAR_SRV", value: "${CLAUDE_CODE_OAUTH_TOKEN}" },
      ],
    );
    await ok("launch", {
      sessionId: "s-mcp-env",
      projectId: "p1",
      orderId: "W9",
      runtimeMode: "full-access",
      workspace: { type: "root" },
      prompt: "hello",
      runId: "r-mcp-env",
      role: "lead",
      mcpRole: "lead",
      mcp: { userServers: false, servers: [fake] },
      claudeAccount: { kind: "person", personId: "p_aaaaaaaa" },
    });
    await until("s-mcp-env run", () => service.store.session("s-mcp-env")?.summary.latestRun?.status === "completed");
    const sessionDir = join(nodeHome, "sessions", "s-mcp-env");
    const rawMcp = readFileSync(join(sessionDir, "mcp.json"), "utf8");
    const cfg = JSON.parse(rawMcp);
    const wrapper = join(sessionDir, "mcp-run", "0.sh");
    expect(cfg.mcpServers.fake).toEqual({ type: "stdio", command: "/bin/sh", args: [wrapper], env: {} });
    expect(statSync(join(sessionDir, "mcp-run")).mode & 0o777).toBe(0o700);
    expect(statSync(wrapper).mode & 0o777).toBe(0o600);
    // No bot/order/server values or empty-string clears sit in mcp.json for Claude Code to interpolate.
    for (const leaked of ["bot-mcp-anthropic-key", "ghs_mcp_order_token", "${ANTHROPIC_API_KEY}", TOKEN]) {
      expect(rawMcp).not.toContain(leaked);
    }
    expect(cfg.mcpServers.fleetd.env.GH_TOKEN).toBeUndefined();
    expect(cfg.mcpServers.fleetd.env.ANTHROPIC_API_KEY).toBeUndefined();

    // Simulate Claude Code inheriting workspace + `~/.claude/settings.json` + `--settings` credentials.
    const inherited = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home.dir,
      ANTHROPIC_API_KEY: "settings-or-ws-key",
      ANTHROPIC_AUTH_TOKEN: "settings-or-ws-auth",
      ANTHROPIC_BASE_URL: "https://ws-proxy.devbox.test",
      CLAUDE_CODE_OAUTH_TOKEN: "tok-alice-0123",
      OPENAI_API_KEY: "ws-openai-key",
      GEMINI_API_KEY: "ws-gemini-key",
      BASH_ENV: join(sessionDir, "env.sh"),
      CLAUDE_ENV_FILE: join(sessionDir, "env.sh"),
    };
    const got = runWrapped(cfg.mcpServers.fake, inherited);
    expect(got.arg).toBe("${ANTHROPIC_API_KEY}");
    expect(got.env).toEqual({
      ANTHROPIC_API_KEY: "bot-mcp-anthropic-key",
      ANTHROPIC_AUTH_TOKEN: null,
      ANTHROPIC_BASE_URL: null,
      CLAUDE_CODE_OAUTH_TOKEN: null,
      OPENAI_API_KEY: null,
      GEMINI_API_KEY: null,
      BOT_MCP_VAR: "from-server",
      DOLLAR_BOT: "${ANTHROPIC_API_KEY}/${CLAUDE_CODE_OAUTH_TOKEN}/${ANTHROPIC_AUTH_TOKEN}/${ANTHROPIC_BASE_URL}",
      DOLLAR_SRV: "${CLAUDE_CODE_OAUTH_TOKEN}",
      GH_TOKEN: "ghs_mcp_order_token",
      TOKEN,
      HOME: home.dir,
      BASH_ENV: null,
      CLAUDE_ENV_FILE: null,
      _FLEETD_SKIP_OWN_HOME: null,
    });

    // Without a bot ANTHROPIC_API_KEY (and with a legacy ownHome present), harness auth vars stay genuinely unset
    // (never leaked and never "") and ownHome does not rewrite the stdio MCP server's HOME.
    await ok("project_env", { projectId: "p1", set: [], remove: ["ANTHROPIC_API_KEY"] });
    const ownHome = join(nodeHome, "navis", "p1", "home");
    mkdirSync(ownHome, { recursive: true });
    try {
      await ok("project_env", { projectId: "p1", set: [{ name: "BOT_MCP_VAR", value: "from-bot" }], remove: [] });
      const gotNoKey = runWrapped(cfg.mcpServers.fake, inherited);
      expect(gotNoKey.env.ANTHROPIC_API_KEY).toBeNull();
      expect(gotNoKey.env.ANTHROPIC_BASE_URL).toBeNull();
      expect(gotNoKey.env.ANTHROPIC_AUTH_TOKEN).toBeNull();
      expect(gotNoKey.env.CLAUDE_CODE_OAUTH_TOKEN).toBeNull();
      expect(gotNoKey.env.HOME).toBe(home.dir);
      expect(gotNoKey.env._FLEETD_SKIP_OWN_HOME).toBeNull();
    } finally {
      rmSync(join(nodeHome, "navis", "p1"), { recursive: true, force: true });
    }

    // Restarting with no configured stdio servers removes stale wrapper scripts holding secrets.
    await ok("stop", { sessionId: "s-mcp-env" });
    await ok("send", { sessionId: "s-mcp-env", runId: "r-mcp-env-2", text: "again", mcp: { userServers: false, servers: [] } });
    await until("s-mcp-env second run", () => service.store.session("s-mcp-env")?.summary.latestRun?.id === "r-mcp-env-2" && service.store.session("s-mcp-env")?.summary.latestRun?.status === "completed");
    expect(existsSync(join(sessionDir, "mcp-run"))).toBe(false);
    await ok("stop", { sessionId: "s-mcp-env" });
  } finally {
    await ok("project_env", { projectId: "p1", set: [], remove: ["BOT_MCP_VAR", "DOLLAR_BOT", "ANTHROPIC_API_KEY"] });
  }
});

test("a writer of a bot that asks starts with the hook that leaves a custom connection's sends to its lead, and without it once the bot stops asking", async () => {
  const acme = { ...server(script(), []), name: "acme", roles: { lead: true, writers: true, reviewers: true } };
  const leadsOwn = { ...server(script(), []), name: "ledger" };
  const pre = (id: string) => JSON.parse(readFileSync(join(nodeHome, "sessions", id, "settings.json"), "utf8")).hooks?.PreToolUse as { matcher?: string; hooks: { command: string }[] }[] | undefined;
  const done = (id: string, run: string) => () => service.store.session(id)?.summary.latestRun?.id === run && service.store.session(id)?.summary.latestRun?.status === "completed";
  const launch = (sessionId: string, role: "lead" | "worker", mcpRole: "lead" | "writer" | "reviewer", asking?: string[]) =>
    ok("launch", { sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1", role, mcpRole, mcp: { userServers: true, servers: [acme, leadsOwn], ...(asking ? { asking } : {}) } });
  // On Never the hub names nothing: an agent starts as it did before.
  await launch("s8", "worker", "writer");
  await until("the writer's first turn on Never", done("s8", "r1"));
  const before = pre("s8");
  expect(JSON.stringify(before ?? [])).not.toContain("lead-only-hook");
  await ok("stop", { sessionId: "s8" });
  // On Every send or When unsure it names the bot's custom connections: the writer's own among them are hooked.
  await launch("s9", "worker", "writer", ["acme", "ledger"]);
  await until("the writer's first turn", done("s9", "r1"));
  const held = leadOnly.hook([join(home.dir, "host.sh")], { role: "writer", servers: ["acme"] });
  expect(pre("s9")).toEqual([...(before ?? []), held]);
  expect(held.hooks[0]!.command).toContain("'lead-only-hook' 'writer' 'acme'");
  expect(new RegExp(held.matcher).test("mcp__acme__send_message")).toBe(true);
  expect(new RegExp(held.matcher).test("mcp__ledger__send_message")).toBe(false);
  // The person sets Never: the hub's next send names none, which reaches the writer at its next start.
  await ok("send", { sessionId: "s9", runId: "r2", text: "again", mcp: { userServers: true, servers: [acme, leadsOwn] } });
  await until("the writer's second turn", done("s9", "r2"));
  expect(pre("s9")).toEqual([...(before ?? []), held]);
  await ok("stop", { sessionId: "s9" });
  await ok("send", { sessionId: "s9", runId: "r3", text: "after a start", mcp: { userServers: true, servers: [acme, leadsOwn] } });
  await until("the writer's turn after a start", done("s9", "r3"));
  expect(pre("s9")).toEqual(before);
  await ok("stop", { sessionId: "s9" });
  // A reviewer gets its own line, and a lead none: it asks its person itself.
  await launch("s10", "worker", "reviewer", ["acme", "ledger"]);
  await until("the reviewer's first turn", done("s10", "r1"));
  expect(pre("s10")?.at(-1)?.hooks[0]!.command).toContain("'lead-only-hook' 'reviewer' 'acme'");
  await ok("stop", { sessionId: "s10" });
  await launch("s11", "lead", "lead", ["acme", "ledger"]);
  await until("the lead's first turn", done("s11", "r1"));
  expect(JSON.stringify(pre("s11") ?? [])).not.toContain("lead-only-hook");
  await ok("stop", { sessionId: "s11" });
}, 20_000);

test("a lead's turn for another person runs on that person's Claude account, the same conversation started again on it", async () => {
  await ok("claude_account_secret", { account: { kind: "person", personId: "p_aaaaaaaa" }, set: { sealed: sealed("tok-alice-0123") } });
  await ok("claude_account_secret", { account: { kind: "person", personId: "p_bbbbbbbb" }, set: { sealed: sealed("tok-bob-4567") } });
  const alice = { kind: "person", personId: "p_aaaaaaaa" };
  const bob = { kind: "person", personId: "p_bbbbbbbb" };
  const env = () => readFileSync(join(nodeHome, "hosts", "s7.env"), "utf8").split("\n");
  const done = (run: string) => () => service.store.session("s7")?.summary.latestRun?.id === run && service.store.session("s7")?.summary.latestRun?.status === "completed";
  await ok("launch", { sessionId: "s7", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1", role: "lead", claudeAccount: alice });
  await until("Alice's turn", done("r1"));
  expect(env()).toContain("CLAUDE_CODE_OAUTH_TOKEN=tok-alice-0123");
  // Bob's turn: the process on Alice's account ends between turns, and his runs on his.
  await ok("send", { sessionId: "s7", runId: "r2", text: "Bob asks", claudeAccount: bob });
  await until("Bob's turn", done("r2"));
  expect(env()).toContain("CLAUDE_CODE_OAUTH_TOKEN=tok-bob-4567");
  expect(env()).not.toContain("CLAUDE_CODE_OAUTH_TOKEN=tok-alice-0123");
  expect(service.store.session("s7")?.local.claudeAccount).toEqual(bob);
  // His next turn stays on his.
  await ok("send", { sessionId: "s7", runId: "r3", text: "Bob again", claudeAccount: bob });
  await until("Bob's next turn", done("r3"));
  expect(env()).toContain("CLAUDE_CODE_OAUTH_TOKEN=tok-bob-4567");
  await ok("stop", { sessionId: "s7" });
});

test("a session whose Claude account is gone fails to start rather than run on the machine's login", async () => {
  await ok("claude_account_secret", { account: { kind: "person", personId: "p_gone0000" }, set: { sealed: sealed("tok-gone") } });
  await ok("claude_account_secret", { account: { kind: "person", personId: "p_gone0000" } });
  const launched = await call("launch", {
    sessionId: "s2",
    projectId: "p1",
    runtimeMode: "full-access",
    workspace: { type: "root" },
    prompt: "hi",
    runId: "r1",
    claudeAccount: { kind: "person", personId: "p_gone0000" },
  });
  expect(launched.result).toMatchObject({ err: { code: "runner_unavailable", message: expect.stringContaining("The Claude sign-in this agent ran on was removed") } });
  expect(service.store.session("s2")?.summary.latestRun?.status).toBe("failed");
});

test("read_image takes a file in the session's own $TMPDIR, never another session's, nor through a $TMPDIR swapped for a link", async () => {
  for (const sessionId of ["s5", "s6"])
    await ok("launch", { sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1" });
  const mine = service.sessionScratch("s5")!;
  const theirs = service.sessionScratch("s6")!;
  expect(mine).not.toBe(theirs);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20, 1)]);
  mkdirSync(mine, { recursive: true });
  mkdirSync(theirs, { recursive: true });
  writeFileSync(join(mine, "proof.png"), png);
  writeFileSync(join(theirs, "theirs.png"), png);
  writeFileSync(join(nodeHome, "key.png"), png);
  const refused = async (path: string) => ((await call("read_image", { sessionId: "s5", path })).result as { err: { message: string } }).err.message;
  expect(await ok("read_image", { sessionId: "s5", path: join(mine, "proof.png") })).toMatchObject({ name: "proof.png", mime: "image/png" });
  expect(await refused(join(theirs, "theirs.png"))).toContain("is outside your working directory");
  expect(await refused(join(mine, "../../key.png"))).toContain("is outside your working directory");
  // The agent swaps its $TMPDIR for a link to another session's, or to the node's home: neither is its own then.
  rmSync(mine, { recursive: true });
  symlinkSync(theirs, mine);
  expect(await refused(join(mine, "theirs.png"))).toContain("is outside your working directory");
  rmSync(mine);
  symlinkSync(nodeHome, mine);
  expect(await refused(join(mine, "key.png"))).toContain("is outside your working directory");
  rmSync(mine);
  for (const sessionId of ["s5", "s6"]) await ok("stop", { sessionId });
});

test("read_download reads a file a screen's browser downloaded, from that session's own downloads folder only", async () => {
  const dir = downloadsDir(nodeHome, "B1");
  mkdirSync(dir, { recursive: true });
  const pdf = Buffer.from("%PDF-1.7 a dummy PDF");
  writeFileSync(join(dir, "dummy.pdf"), pdf);
  writeFileSync(join(dir, "fake.pdf"), "not a pdf");
  writeFileSync(join(nodeHome, "outside.pdf"), pdf);
  expect(await ok("read_download", { sessionId: "B1", name: "dummy.pdf" })).toEqual({ kind: "image", name: "dummy.pdf", mime: "application/pdf", bytes: pdf.length, dataB64: pdf.toString("base64") });
  const refused = async (sessionId: string, name: string) => ((await call("read_download", { sessionId, name })).result as { err: { code: string; message: string } }).err;
  expect((await refused("B1", "fake.pdf")).code).toBe("invalid");
  expect((await refused("B1", "../../outside.pdf")).message).toBe("../../outside.pdf is no download of screen B1");
  expect((await refused("../B1", "dummy.pdf")).message).toBe("dummy.pdf is no download of screen ../B1");
  expect((await refused("B2", "dummy.pdf")).code).toBe("invalid");
});

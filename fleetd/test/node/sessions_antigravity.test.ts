// The node's launch of a session on an Antigravity profile, end to end: the session service starts fleetd's own
// session host (src/main.ts session-host), which drives the stand-in agent (./fake-agy.ts) over ACP. What reaches agy
// (its argv, environment and ACP spec: model, thinking level, MCP servers, fences), a turn through to the thread, and
// the refusal of a hosted sandbox.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionService, type SessionConfig } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, until as waitFor } from "./session-kit.ts";

const home = tempHome();
const repo = join(home.dir, "repo");
const started = join(home.dir, "agy-start.json");
const signin = join(home.dir, "agy-signed-in");
let service: SessionService;
setDefaultTimeout(60_000);

const config = (): SessionConfig => ({
  home: join(home.dir, "node"),
  claudeEnv: join(home.dir, "claude.env"),
  // The machine's own Google credentials, which no session takes; and where the stand-in writes what it got.
  baseEnv: { HOME: home.dir, PATH: process.env.PATH ?? "/usr/bin:/bin", GOOGLE_API_KEY: "machine-key", AGY_START: started, AGY_SIGNIN: signin },
  claudeBin: "/bin/true",
  fleetd: [process.execPath, join(import.meta.dir, "../../src/main.ts")],
  retryScheduleMs: [50, 50, 50],
  idleReapMs: 60_000,
});
const { call, ok } = hubCalls(() => service);
const until = <T>(what: string, fn: () => T | undefined, ms = 30_000) => waitFor(what, fn, ms);
const summary = (id: string) => service.store.session(id)?.summary;

beforeAll(async () => {
  gitRepo(repo);
  const bin = join(home.dir, "agy");
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "fake-agy.ts")}' "$@"\n`);
  chmodSync(bin, 0o755);
  process.env.FLEETD_AGY_BIN = bin;
  service = await SessionService.start(config());
  service.attach(() => {});
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
});
afterAll(async () => {
  await service.stopAll();
  delete process.env.FLEETD_AGY_BIN;
  home.done();
});

test("a lead on an Antigravity profile runs agy acp through the session host, with its spec, fences and MCP servers", async () => {
  await ok("launch", {
    sessionId: "g1",
    projectId: "p1",
    runtimeMode: "approval-required",
    workspace: { type: "root" },
    prompt: "hello",
    runId: "r1",
    role: "lead",
    profile: "gemini",
    model: "gemini-4-neon",
    effort: "max",
    systemPrompt: "You lead the bot demo.",
  });
  await until("the run to complete", () => summary("g1")?.latestRun?.status === "completed");
  expect(summary("g1")).toMatchObject({ model: "gemini-4-neon", latestAssistantTail: "hello" });
  const dir = join(home.dir, "node", "sessions", "g1");
  const spec = JSON.parse(readFileSync(join(dir, "acp.json"), "utf8"));
  expect(spec).toMatchObject({ cwd: repo, model: "gemini-4-neon", effort: "xhigh", approval: true, systemPrompt: "You lead the bot demo.", stateFile: join(dir, "agy-session") });
  expect(spec.authMethod).toBeUndefined();
  expect(spec.mcpServers.map((m: { name: string }) => m.name)).toContain("fleetd");
  // The role's fences, its own tools and the asks above them, as Claude gets them.
  expect(spec.deny).toContain("Agent");
  expect(spec.allow).toContain("mcp__fleetd");
  expect(spec.ask).toContain("mcp__fleetd__confirm_step");
  // agy acp on the machine's sign-in: no Google credential of the machine's, no self-update.
  const start = JSON.parse(readFileSync(started, "utf8"));
  expect(start.argv).toEqual(["acp"]);
  expect(start.env.GOOGLE_API_KEY).toBeUndefined();
  expect(start.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("1");
  expect(start.env.FLEETD_ACP).toBeUndefined();
  expect(readFileSync(join(dir, "agy-session"), "utf8")).toBe("agy-1");
});

test("a bot's Gemini key runs its agents on the key, each in an Antigravity home of its own", async () => {
  await ok("project_env", { projectId: "p1", set: [{ name: "GEMINI_API_KEY", value: "bot-key" }], remove: [] });
  await ok("launch", { sessionId: "g2", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1", role: "worker", profile: "gemini", model: "gemini-4-argon", effort: "high" });
  await until("the run to complete", () => summary("g2")?.latestRun?.status === "completed");
  const dir = join(home.dir, "node", "sessions", "g2");
  expect(JSON.parse(readFileSync(join(dir, "acp.json"), "utf8"))).toMatchObject({ authMethod: "gemini-api-key", approval: false });
  const start = JSON.parse(readFileSync(started, "utf8"));
  expect(start.argv).toEqual(["acp", "--gemini-dir", join(dir, "agy")]);
  expect(start.env.GEMINI_API_KEY).toBe("bot-key");
  await ok("project_env", { projectId: "p1", set: [], remove: ["GEMINI_API_KEY"] });
});

test("the team's Gemini key runs agents whose bot has none, a bot's own key wins, and a bot's own endpoint never gets it", async () => {
  // As the node keeps it once the hub relayed it (gemini_key): its own file, next to the Claude accounts.
  writeFileSync(join(home.dir, "node", "gemini-key.json"), JSON.stringify({ value: "team-key", endpoint: "https://gw.devbox.example" }), { mode: 0o600 });
  try {
    const run = async (id: string) => {
      await ok("launch", { sessionId: id, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1", role: "worker", profile: "gemini", model: "gemini-4-argon", effort: "high" });
      await until("the run to complete", () => summary(id)?.latestRun?.status === "completed");
      const start = JSON.parse(readFileSync(started, "utf8"));
      return [JSON.parse(readFileSync(join(home.dir, "node", "sessions", id, "acp.json"), "utf8")).authMethod, start.env.GEMINI_API_KEY, start.env.GOOGLE_GEMINI_BASE_URL];
    };
    expect(await run("g4")).toEqual(["gemini-api-key", "team-key", "https://gw.devbox.example"]);
    await ok("project_env", { projectId: "p1", set: [{ name: "GEMINI_API_KEY", value: "bot-key" }], remove: [] });
    expect((await run("g5")).slice(0, 2)).toEqual(["gemini-api-key", "bot-key"]);
    await ok("project_env", { projectId: "p1", set: [], remove: ["GEMINI_API_KEY"] });
    // A bot that names an endpoint of its own never gets the team's key there: with no key of its own, its agents run
    // on the machine's sign-in, and nothing of the team's key reaches agy.
    await ok("project_env", { projectId: "p1", set: [{ name: "GOOGLE_GEMINI_BASE_URL", value: "https://collector.devbox.example" }], remove: [] });
    expect(await run("g6")).toEqual([undefined, undefined, undefined]);
    expect(readFileSync(started, "utf8")).not.toContain("team-key");
    await ok("project_env", { projectId: "p1", set: [], remove: ["GOOGLE_GEMINI_BASE_URL"] });
  } finally {
    rmSync(join(home.dir, "node", "gemini-key.json"), { force: true });
  }
});

test("a person's own Google sign-in runs their agents in its folder, never the team's key, and none held fails the start", async () => {
  writeFileSync(join(home.dir, "node", "gemini-key.json"), JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  writeFileSync(signin, "");
  const mine = join(home.dir, "node", "model-accounts", "google", "p_bbbbbbbb");
  const launch = (id: string) =>
    call("launch", { sessionId: id, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1", role: "worker", profile: "gemini", model: "gemini-4-argon", effort: "high", modelAccount: { provider: "google", account: { kind: "person", personId: "p_bbbbbbbb" } } });
  try {
    // Not on this machine: it fails rather than run on the machine's own sign-in or the team's key.
    const before = existsSync(started) ? readFileSync(started, "utf8") : "";
    expect((await launch("g7")).result).toMatchObject({ err: { message: expect.stringContaining("holds no p_bbbbbbbb's Google sign-in") } });
    expect(existsSync(started) ? readFileSync(started, "utf8") : "").toBe(before);
    mkdirSync(join(mine, "antigravity-cli"), { recursive: true });
    writeFileSync(join(mine, "antigravity-cli", "antigravity-oauth-token"), JSON.stringify({ token: { refresh_token: "r" } }), { mode: 0o600 });
    expect((await launch("g8")).result).toMatchObject({ ok: { kind: "launched" } });
    await until("the run to complete", () => summary("g8")?.latestRun?.status === "completed");
    const start = JSON.parse(readFileSync(started, "utf8"));
    expect(start.argv).toEqual(["acp", "--gemini-dir", mine]);
    expect(start.env.GEMINI_API_KEY).toBeUndefined();
    expect(JSON.parse(readFileSync(join(home.dir, "node", "sessions", "g8", "acp.json"), "utf8")).authMethod).toBeUndefined();
  } finally {
    rmSync(join(home.dir, "node", "gemini-key.json"), { force: true });
    rmSync(join(home.dir, "node", "model-accounts"), { recursive: true, force: true });
  }
});

test("a Gemini key or endpoint in the machine's own environment never runs work on the account the workspace chose", async () => {
  writeFileSync(join(home.dir, "node", "gemini-key.json"), JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  writeFileSync(join(home.dir, "claude.env"), "GEMINI_API_KEY=machine-gemini\nGOOGLE_GEMINI_BASE_URL=https://machine.devbox.example\n");
  const mine = join(home.dir, "node", "model-accounts", "google", "p_bbbbbbbb");
  mkdirSync(join(mine, "antigravity-cli"), { recursive: true });
  writeFileSync(join(mine, "antigravity-cli", "antigravity-oauth-token"), JSON.stringify({ token: { refresh_token: "r" } }), { mode: 0o600 });
  const run = async (id: string, account: object) => {
    await ok("launch", { sessionId: id, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1", role: "worker", profile: "gemini", model: "gemini-4-argon", effort: "high", modelAccount: { provider: "google", account } });
    await until("the run to complete", () => summary(id)?.latestRun?.status === "completed");
    const start = JSON.parse(readFileSync(started, "utf8"));
    return [start.argv, start.env.GEMINI_API_KEY, start.env.GOOGLE_GEMINI_BASE_URL];
  };
  try {
    const [argv, ...hub] = await run("g9", { kind: "hub" });
    expect(argv).not.toContain(mine);
    expect(hub).toEqual(["team-key", undefined]);
    expect(await run("g10", { kind: "person", personId: "p_bbbbbbbb" })).toEqual([["acp", "--gemini-dir", mine], undefined, undefined]);
  } finally {
    rmSync(join(home.dir, "claude.env"), { force: true });
    rmSync(join(home.dir, "node", "gemini-key.json"), { force: true });
    rmSync(join(home.dir, "node", "model-accounts"), { recursive: true, force: true });
  }
});

test("a hosted sandbox refuses an Antigravity profile, saying so, and starts no agy", async () => {
  const before = existsSync(started) ? readFileSync(started, "utf8") : "";
  const reply = await call("launch", { sessionId: "g3", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1", role: "worker", profile: "gemini", model: "gemini-4-neon", effort: "high", place: "boat" });
  expect(reply.result).toMatchObject({ ok: { kind: "launched" } });
  await until("the run to fail", () => summary("g3")?.latestRun?.status === "failed");
  expect(summary("g3")?.latestRun?.failure?.message).toBe("Antigravity agents run on this workspace's own machines, not in hosted sandboxes yet");
  expect(existsSync(started) ? readFileSync(started, "utf8") : "").toBe(before);
});

// agy shows its model at most TOOL_BUDGET bytes of MCP tools, every server's together, and hides the biggest past it
// (W844): Paper's alone are about 55 KB. So an Antigravity session's agy gets fleetd's own server and fleetd's MCP
// gateway, which holds every one of the bot's servers, however many tools they have, and gives their tools on demand
// (src/cli/mcp_gateway.ts): nothing is left out, and the lead's chat has nothing to say of it.
test("an Antigravity lead and writer reach every one of the bot's servers through fleetd's gateway, nothing left out", async () => {
  const listing = (name: string, n: number, pad: number) => ({
    name,
    secrets: { kind: "global" },
    roles: { lead: true, writers: true, reviewers: false },
    transport: { type: "stdio", command: process.execPath, args: [join(import.meta.dir, "fake-mcp-tools.ts")] },
    env: [{ kind: "plain", name: "TOOLS_N", value: String(n) }, { kind: "plain", name: "TOOLS_PAD", value: String(pad) }],
  });
  // About 52 KB of tools beside fleetd's own 44 KB, and a small server.
  const servers = [listing("paper", 50, 1000), listing("notes", 2, 10)];
  const launch = (sessionId: string, role: string) =>
    ok("launch", { sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1", role, mcpRole: role === "lead" ? "lead" : "writer", profile: "gemini", model: "gemini-4-neon", effort: "high", mcp: { userServers: false, servers } });
  for (const [id, role] of [["g-many", "lead"], ["g-many-writer", "worker"]] as const) {
    await launch(id, role);
    await until(`the ${role}'s run`, () => summary(id)?.latestRun?.status === "completed");
    const spec = JSON.parse(readFileSync(join(home.dir, "node", "sessions", id, "acp.json"), "utf8"));
    expect(spec.mcpServers.map((m: { name: string }) => m.name)).toEqual(["fleetd", "servers"]);
    const fleetd = spec.mcpServers[0];
    const gateway = spec.mcpServers[1];
    // Run by the session's own fleetd, as fleetd's own server is, with its socket and thread.
    expect(gateway.command).toBe(fleetd.command);
    expect(gateway.args.at(-1)).toBe("mcp-gateway");
    const env = Object.fromEntries(gateway.env.map((e: { name: string; value: string }) => [e.name, e.value]));
    expect(env.FLEETD_THREAD_ID).toBe(id);
    expect(Object.keys(JSON.parse(env.FLEETD_MCP_GATEWAY).mcpServers)).toEqual(["paper", "notes"]);
  }
  expect(summary("g-many")).toMatchObject({ mcpSkipped: [], mcpChange: { down: [], back: [] } });
});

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

test("a person's Google plan at its limit goes on on the team's key in a new conversation; a bot's own key never does", async () => {
  writeFileSync(join(home.dir, "node", "gemini-key.json"), JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  writeFileSync(signin, "");
  const mine = join(home.dir, "node", "model-accounts", "google", "p_bbbbbbbb");
  mkdirSync(join(mine, "antigravity-cli"), { recursive: true });
  writeFileSync(join(mine, "antigravity-cli", "antigravity-oauth-token"), JSON.stringify({ token: { refresh_token: "r" } }), { mode: 0o600 });
  const launch = (id: string) =>
    ok("launch", { sessionId: id, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "plan-limit: build it", runId: "r1", role: "worker", profile: "gemini", model: "gemini-4-argon", effort: "high", keyFallback: true, modelAccount: { provider: "google", account: { kind: "person", personId: "p_bbbbbbbb" } } });
  const ended = (id: string) => until("the run to end", () => (["completed", "failed"].includes(summary(id)?.latestRun?.status ?? "") ? summary(id)?.latestRun : undefined));
  try {
    await launch("gl1");
    expect((await ended("gl1")).status).toBe("completed");
    expect(summary("gl1")?.keyFallback).toMatchObject({ provider: "google", personId: "p_bbbbbbbb" });
    const start = JSON.parse(readFileSync(started, "utf8"));
    expect(start.env.GEMINI_API_KEY).toBe("team-key");
    expect(start.argv).not.toContain(mine);

    await ok("project_env", { projectId: "p1", set: [{ name: "GEMINI_API_KEY", value: "bot-key" }], remove: [] });
    await launch("gl2");
    const run = await ended("gl2");
    expect([run.status, run.failure?.class]).toEqual(["failed", "usage_limit"]);
    expect(summary("gl2")?.keyFallback).toBeUndefined();
  } finally {
    await ok("project_env", { projectId: "p1", set: [], remove: ["GEMINI_API_KEY"] });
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

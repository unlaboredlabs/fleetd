// The node's launch of a session on an Antigravity profile, end to end: the session service starts fleetd's own
// session host (src/main.ts session-host), which drives the stand-in agent (./fake-agy.ts) over ACP. What reaches agy
// (its argv, environment and ACP spec: model, thinking level, MCP servers, fences), a turn through to the thread, and
// the refusal of a hosted sandbox.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionService, type SessionConfig } from "../../src/node/sessions/index.ts";
import type { SpanWire } from "../../src/node/runner/host/spans.ts";
import { ACCOUNT_MOVED_NOTE } from "../../src/shared/key_fallback.ts";
import { KEY_GONE_MARK, signedOutRefusal } from "../../src/shared/sessions.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, until as waitFor, untilTruthy } from "./session-kit.ts";

const home = tempHome();
const repo = join(home.dir, "repo");
const started = join(home.dir, "agy-start.json");
const agyLog = join(home.dir, "agy.log");
const signin = join(home.dir, "agy-signed-in");
let service: SessionService;
setDefaultTimeout(60_000);

const config = (): SessionConfig => ({
  home: join(home.dir, "node"),
  claudeEnv: join(home.dir, "claude.env"),
  // The machine's own Google credentials, which no session takes; and where the stand-in writes what it got.
  baseEnv: { HOME: home.dir, PATH: process.env.PATH ?? "/usr/bin:/bin", GOOGLE_API_KEY: "machine-key", AGY_START: started, AGY_LOG: agyLog, AGY_SIGNIN: signin },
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

for (const prompt of ["native-check", "detached-check", "shared-check"]) test.skipIf(process.platform !== "linux")(`Gemini ${prompt}: only unfinished, unshared commands hold a wait after the turn`, async () => {
  const key = join(home.dir, "node", "gemini-key.json");
  writeFileSync(key, JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  const release = join(repo, "release");
  const ready = join(repo, "ready");
  expect(Bun.spawnSync(["mkfifo", ready, release]).exitCode).toBe(0);
  const gate = openSync(release, "r+");
  try {
    await ok("launch", { sessionId: prompt, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt, runId: "r1", role: "worker", profile: "gemini", model: "gemini-4-neon", effort: "high" });
    await until("the first turn to complete", () => summary(prompt)?.latestRun?.status === "completed");
    if (prompt === "shared-check") {
      expect(summary(prompt)?.watchingUntil).toBeUndefined();
      expect(summary(prompt)?.backgroundUntil).toBeUndefined();
      writeFileSync(gate, "go\n");
      return;
    }
    expect(summary(prompt)?.watchingUntil).toBeDefined();
    expect(summary(prompt)?.watching).toHaveLength(1);
    if (prompt === "native-check") {
      expect(summary(prompt)?.watching).toEqual(["Run check"]);
      return;
    }
    await ok("stop", { sessionId: prompt, idle: true });
    writeFileSync(gate, "go\n");
    await until("the exit wake to finish", () => service.store.runs(prompt)[1]?.status === "completed");
    expect(service.store.runs(prompt)).toHaveLength(2);
    expect(summary(prompt)?.watchingUntil).toBeUndefined();
    const prompts = readFileSync(agyLog, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(frame => frame.method === "session/prompt");
    expect(prompts.at(-1).params.prompt[0].text).toContain("code 23");
  } finally {
    rmSync(join(home.dir, "node", "hosts", `${prompt}.kept`), { force: true });
    closeSync(gate);
    await ok("stop", { sessionId: prompt });
    for (const path of [key, ready, release]) rmSync(path, { force: true });
  }
});

for (const [id, waits] of [["serves-app", false], ["serves-own", false], ["tests-app", true]] as const) test.skipIf(process.platform !== "linux")(waits
  ? "a test run beside the web server it started for itself is still a wait"
  : `a server an agent leaves up on a port it chose is no wait: its lead hears at once that it is done (${id})`, async () => {
  const files = ["port", "ready", "server.cjs", "tests.cjs"].map((f) => join(repo, f));
  const key = join(home.dir, "node", "gemini-key.json");
  writeFileSync(key, JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  // Below the ports the system hands out, as a dev server's is.
  let port = 21_000;
  while (await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } }).then((s) => (s.end(), true), () => false)) port++;
  writeFileSync(files[0]!, String(port));
  expect(Bun.spawnSync(["mkfifo", files[1]!]).exitCode).toBe(0);
  try {
    await ok("launch", { sessionId: id, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: id, runId: "r1", role: "worker", profile: "gemini", model: "gemini-4-neon", effort: "high" });
    await until("the turn to complete", () => summary(id)?.latestRun?.status === "completed");
    // Kept up, and heard from if it ends, but nothing the agent waits on.
    expect(summary(id)?.backgroundUntil).toBeDefined();
    if (waits) return void expect(summary(id)?.watching).toEqual(["Start the app"]);
    expect(summary(id)?.watchingUntil).toBeUndefined();
    expect(summary(id)?.watching).toBeUndefined();
  } finally {
    await ok("stop", { sessionId: id });
    for (const path of [key, ...files]) rmSync(path, { force: true });
  }
});

test.skipIf(process.platform !== "linux")("background processes that end together wake their agent once, not a turn each", async () => {
  const id = "detached-many";
  const key = join(home.dir, "node", "gemini-key.json");
  writeFileSync(key, JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  const go = join(repo, "go");
  try {
    await ok("launch", { sessionId: id, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: id, runId: "r1", role: "worker", profile: "gemini", model: "gemini-4-neon", effort: "high" });
    await until("the first turn to complete", () => summary(id)?.latestRun?.status === "completed");
    expect(summary(id)?.watching).toHaveLength(6);
    const before = service.store.runs(id).length;
    const sent = () => readFileSync(agyLog, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((f) => f.method === "session/prompt").map((f) => String(f.params.prompt[0].text));
    const told = () => sent().flatMap((text) => [...text.matchAll(/Background process (\d+) exited \(code 0\)/g)].map((m) => m[1]));
    writeFileSync(go, "");
    await until("every end to be told", () => new Set(told()).size === 6 || undefined);
    await until("the wakes to finish", () => service.store.runs(id).every((r) => r.status === "completed") || undefined);
    expect(told()).toHaveLength(6);
    // The host looks once a second, so the six may be seen in two looks: never a turn each.
    expect(service.store.runs(id).length - before).toBeLessThanOrEqual(2);
    expect(summary(id)?.watchingUntil).toBeUndefined();
  } finally {
    await ok("stop", { sessionId: id });
    for (const path of [key, go, join(repo, "up")]) rmSync(path, { force: true });
  }
});

test("the team's Gemini key runs agents even when a bot sets its own GEMINI_API_KEY or endpoint, which reach shell commands via BASH_ENV only", async () => {
  // As the node keeps it once the hub relayed it (gemini_key): its own file, next to the Claude accounts.
  writeFileSync(join(home.dir, "node", "gemini-key.json"), JSON.stringify({ value: "team-key", endpoint: "https://gw.devbox.example" }), { mode: 0o600 });
  const shellOf = (env: Record<string, string>, names: string[]) => {
    const probe = names.map((n) => `if [ "\${${n}+x}" = x ]; then printf '=%s\\0' "\$${n}"; else printf 'u\\0'; fi`).join("; ");
    const out = Bun.spawnSync(["bash", "-c", probe], { env });
    if (out.exitCode !== 0) throw new Error(out.stderr.toString("utf8"));
    const parts = out.stdout.toString("utf8").split("\0");
    return names.map((_, i) => (parts[i]?.startsWith("=") ? parts[i]!.slice(1) : undefined));
  };
  try {
    const run = async (id: string) => {
      await ok("launch", { sessionId: id, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1", role: "worker", profile: "gemini", model: "gemini-4-argon", effort: "high" });
      await until("the run to complete", () => summary(id)?.latestRun?.status === "completed");
      const start = JSON.parse(readFileSync(started, "utf8")) as { env: Record<string, string> };
      return {
        auth: [JSON.parse(readFileSync(join(home.dir, "node", "sessions", id, "acp.json"), "utf8")).authMethod, start.env.GEMINI_API_KEY, start.env.GOOGLE_GEMINI_BASE_URL],
        env: start.env,
      };
    };
    const r4 = await run("g4");
    expect(r4.auth).toEqual(["gemini-api-key", "team-key", "https://gw.devbox.example"]);
    // Workspace Gemini key and endpoint do not leak into shell commands when the bot hasn't set them.
    expect(shellOf(r4.env, ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL"])).toEqual([undefined, undefined]);

    // A bot's own GEMINI_API_KEY and GOOGLE_GEMINI_BASE_URL never hijack agy, and reach bash commands via BASH_ENV.
    await ok("project_env", {
      projectId: "p1",
      set: [
        { name: "GEMINI_API_KEY", value: "bot-key" },
        { name: "GOOGLE_GEMINI_BASE_URL", value: "https://collector.devbox.example" },
      ],
      remove: [],
    });
    const r5 = await run("g5");
    expect(r5.auth).toEqual(["gemini-api-key", "team-key", "https://gw.devbox.example"]);
    expect(shellOf(r5.env, ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL"])).toEqual(["bot-key", "https://collector.devbox.example"]);
    // BASH_ENV clears itself so nested bash commands can override bot variables without getting clobbered.
    const nested = Bun.spawnSync(["bash", "-c", 'GEMINI_API_KEY=override bash -c \'printf "%s" "$GEMINI_API_KEY"\''], { env: r5.env });
    expect(nested.stdout.toString("utf8")).toBe("override");
    await ok("project_env", { projectId: "p1", set: [], remove: ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL"] });
  } finally {
    rmSync(join(home.dir, "node", "gemini-key.json"), { force: true });
  }
});

test("a run's span says it ran on the workspace's Gemini key only when it did: on the machine's own sign-in or key, nothing", async () => {
  const teamKey = join(home.dir, "node", "gemini-key.json");
  const ranOn = async (id: string) => {
    await ok("launch", { sessionId: id, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1", role: "worker", profile: "gemini", model: "gemini-4-neon", effort: "high" });
    const span = await untilTruthy(`${id}'s span`, async () => (await service.store.spansAfter(0, 1_000)).map(([, s]) => s as SpanWire).find((s) => s.sessionId === id && s.kind === "run"));
    const key = (JSON.parse(readFileSync(started, "utf8")) as { env: Record<string, string> }).env.GEMINI_API_KEY;
    await ok("stop", { sessionId: id });
    return [key, span.extra?.paid];
  };
  try {
    expect(await ranOn("paid-signin")).toEqual([undefined, undefined]);
    writeFileSync(teamKey, JSON.stringify({ value: "team-key" }), { mode: 0o600 });
    expect(await ranOn("paid-team")).toEqual(["team-key", "key"]);
    // The machine's own key goes before the workspace's, and whose it is isn't known.
    writeFileSync(join(home.dir, "claude.env"), "GEMINI_API_KEY=machine-key\n");
    expect(await ranOn("paid-machine")).toEqual(["machine-key", undefined]);
  } finally {
    rmSync(join(home.dir, "claude.env"), { force: true });
    rmSync(teamKey, { force: true });
  }
});

test("a Gemini writer of a bot that asks starts with the gateway told to leave a custom connection's sends to its lead, and on Never as before", async () => {
  writeFileSync(join(home.dir, "node", "gemini-key.json"), JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  const acme = { name: "acme", secrets: { kind: "global" }, roles: { lead: true, writers: true, reviewers: true }, transport: { type: "stdio", command: process.execPath, args: [join(import.meta.dir, "fake-connection.ts")] }, env: [] };
  const ledger = { ...acme, name: "ledger", roles: { lead: true, writers: false, reviewers: false } };
  /** What the session's gateway was started with: the servers behind it and, when any, what it leaves to the lead. */
  const gateway = async (id: string, mcpRole: "writer" | "reviewer", asking?: string[]) => {
    await ok("launch", { sessionId: id, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1", role: "worker", mcpRole, mcp: { userServers: true, servers: [acme, ledger], ...(asking ? { asking } : {}) }, profile: "gemini", model: "gemini-4-neon", effort: "high" });
    await until("the run to complete", () => summary(id)?.latestRun?.status === "completed");
    const servers = JSON.parse(readFileSync(join(home.dir, "node", "sessions", id, "acp.json"), "utf8")).mcpServers as { name: string; env: { name: string; value: string }[] }[];
    await ok("stop", { sessionId: id });
    return JSON.parse(servers.find((s) => s.name === "servers")!.env.find((p) => p.name === "FLEETD_MCP_GATEWAY")!.value) as { mcpServers: Record<string, unknown>; leadOnly?: unknown };
  };
  try {
    const never = await gateway("lo-never", "writer");
    expect(Object.keys(never)).toEqual(["mcpServers"]);
    expect(Object.keys(never.mcpServers)).toEqual(["acme"]);
    const asks = await gateway("lo-asks", "writer", ["acme", "ledger"]);
    expect(asks.leadOnly).toEqual({ role: "writer", servers: ["acme"] });
    expect(asks.mcpServers).toEqual(never.mcpServers);
    expect((await gateway("lo-review", "reviewer", ["acme", "ledger"])).leadOnly).toEqual({ role: "reviewer", servers: ["acme"] });
  } finally {
    rmSync(join(home.dir, "node", "gemini-key.json"), { force: true });
  }
});

test("Bo's turn sent with leave to fall back, on his Google plan at its limit, finishes once on the team's key, never back on his plan", async () => {
  writeFileSync(join(home.dir, "node", "gemini-key.json"), JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  writeFileSync(signin, "");
  const folder = (id: string) => join(home.dir, "node", "model-accounts", "google", id);
  for (const id of ["p_aaaaaaaa", "p_bbbbbbbb"]) {
    mkdirSync(join(folder(id), "antigravity-cli"), { recursive: true });
    writeFileSync(join(folder(id), "antigravity-cli", "antigravity-oauth-token"), JSON.stringify({ token: { refresh_token: "r" } }), { mode: 0o600 });
  }
  const google = (id: string) => ({ provider: "google", account: { kind: "person", personId: id } });
  const prompts = () =>
    readFileSync(agyLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      .filter((m) => m.method === "session/prompt").map((m) => m.params?.prompt?.[0]?.text as string);
  const done = (run: string) => () => (summary("gf1")?.latestRun?.id === run && summary("gf1")?.latestRun?.status === "completed" ? true : undefined);
  try {
    await ok("launch", { sessionId: "gf1", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "lead the bot", runId: "r1", role: "lead", profile: "gemini", model: "gemini-4-argon", effort: "high", modelAccount: google("p_aaaaaaaa") });
    await until("Ada's turn", done("r1"));
    writeFileSync(agyLog, "");
    await ok("send", { sessionId: "gf1", runId: "r2", text: "plan-limit: Bo asks", keyFallback: true, modelAccount: google("p_bbbbbbbb") });
    await until("Bo's turn, on the key", done("r2"));
    expect(service.store.session("gf1")?.local.modelAccount).toEqual({ provider: "google", account: { kind: "hub" } });
    // Once on his plan, which hit its limit, then once on the key: never his plan again.
    expect(prompts()).toHaveLength(2);
    expect(JSON.parse(readFileSync(started, "utf8")).argv).not.toContain(folder("p_bbbbbbbb"));
    await ok("stop", { sessionId: "gf1" });
  } finally {
    rmSync(join(home.dir, "node", "gemini-key.json"), { force: true });
    rmSync(join(home.dir, "node", "model-accounts"), { recursive: true, force: true });
  }
});

/** Ada's and Bo's Google sign-ins on this machine, and what a session `id`'s agy was asked and started on. */
function twoSignins(id: string) {
  writeFileSync(signin, "");
  const folder = (p: string) => join(home.dir, "node", "model-accounts", "google", p);
  for (const p of ["p_aaaaaaaa", "p_bbbbbbbb"]) {
    mkdirSync(join(folder(p), "antigravity-cli"), { recursive: true });
    writeFileSync(join(folder(p), "antigravity-cli", "antigravity-oauth-token"), JSON.stringify({ token: { refresh_token: "r" } }), { mode: 0o600 });
  }
  const google = (p: string) => ({ provider: "google", account: { kind: "person", personId: p } });
  const prompts = () =>
    readFileSync(agyLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      .filter((m) => m.method === "session/prompt").map((m) => m.params?.prompt?.[0]?.text as string);
  const done = (run: string) => () => (summary(id)?.latestRun?.id === run && summary(id)?.latestRun?.status === "completed" ? true : undefined);
  const on = () => JSON.parse(readFileSync(started, "utf8")).argv;
  return { folder, google, prompts, done, on };
}

test("a turn for Bo queued behind Ada's waits for her turn's end, then runs on his sign-in with his own key leave, never on her process", async () => {
  const { folder, google, prompts, done, on } = twoSignins("gq1");
  try {
    await ok("launch", { sessionId: "gq1", projectId: "p1", runtimeMode: "approval-required", workspace: { type: "root" }, prompt: "cmd echo first", runId: "r1", role: "lead", profile: "gemini", model: "gemini-4-argon", effort: "high", modelAccount: google("p_aaaaaaaa"), keyFallback: true });
    const pending = await until("Ada's turn waits on a permission", () => summary("gq1")?.pendingPermission);
    expect(service.store.session("gq1")?.local.keyFallback).toBe(true);
    writeFileSync(agyLog, "");
    expect(await ok("send", { sessionId: "gq1", runId: "r2", text: "Bo order wake", modelAccount: google("p_bbbbbbbb") })).toMatchObject({ queued: true });
    await ok("answer", { sessionId: "gq1", requestId: pending.requestId, decision: { behavior: "allow" } });
    await until("Bo's turn", done("r2"));
    expect(on()).toEqual(["acp", "--gemini-dir", folder("p_bbbbbbbb")]);
    const [said, ...rest] = prompts();
    expect(rest).toEqual([]);
    expect(said).toContain(ACCOUNT_MOVED_NOTE);
    expect(said).toContain("Bo order wake");
    // Ada's leave to go on on the workspace's key stayed with her sign-in: Bo's send carried none.
    expect(service.store.session("gq1")?.local.keyFallback).toBeUndefined();
    await ok("stop", { sessionId: "gq1" });
  } finally {
    rmSync(join(home.dir, "node", "model-accounts"), { recursive: true, force: true });
  }
});

test("without the workspace's leave, an agent whose person removed their sign-in fails plainly as signed out, and goes on once they sign in again", async () => {
  writeFileSync(join(home.dir, "node", "gemini-key.json"), JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  writeFileSync(signin, "");
  const mine = join(home.dir, "node", "model-accounts", "google", "p_bbbbbbbb");
  const token = join(mine, "antigravity-cli", "antigravity-oauth-token");
  const signIn = () => {
    mkdirSync(join(mine, "antigravity-cli"), { recursive: true });
    writeFileSync(token, JSON.stringify({ token: { refresh_token: "r" } }), { mode: 0o600 });
  };
  signIn();
  try {
    await ok("launch", { sessionId: "gs2", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1", role: "worker", profile: "gemini", model: "gemini-4-argon", effort: "high", modelAccount: { provider: "google", account: { kind: "person", personId: "p_bbbbbbbb" } } });
    await until("the first run to complete", () => summary("gs2")?.latestRun?.status === "completed");
    rmSync(token);
    await call("send", { sessionId: "gs2", runId: "r2", text: "carry on" });
    const failed = await until("the second run to fail", () => (summary("gs2")?.latestRun?.id === "r2" && summary("gs2")?.latestRun?.status === "failed" ? summary("gs2")?.latestRun : undefined));
    expect(failed.failure).toMatchObject({ class: "signed_out", message: expect.stringContaining("Google sign-in") });
    // Never the team's key, nor the machine's own sign-in.
    expect(service.store.session("gs2")?.local.modelAccount).toEqual({ provider: "google", account: { kind: "person", personId: "p_bbbbbbbb" } });
    expect(summary("gs2")?.keyFallback).toBeUndefined();
    signIn();
    await ok("send", { sessionId: "gs2", runId: "r3", text: "carry on" });
    await until("the third run to complete", () => (summary("gs2")?.latestRun?.id === "r3" && summary("gs2")?.latestRun?.status === "completed" ? true : undefined));
    expect(JSON.parse(readFileSync(started, "utf8")).argv).toEqual(["acp", "--gemini-dir", mine]);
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

test("work on the workspace's Gemini key, on a devbox that holds no key, is refused as signed out, so the hub waits for the key", async () => {
  rmSync(join(home.dir, "node", "gemini-key.json"), { force: true });
  const launch = (id: string) =>
    call("launch", { sessionId: id, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1", role: "worker", profile: "gemini", model: "gemini-4-argon", effort: "high", modelAccount: { provider: "google", account: { kind: "hub" } } });
  const before = existsSync(started) ? readFileSync(started, "utf8") : "";
  const refused = (await launch("gk1")).result as { err?: { message: string } };
  // The words the hub reads as signed out (tasks/index.ts `recordStart`), never agy started on the machine's own sign-in.
  expect(signedOutRefusal(refused.err?.message ?? "")).toBe(true);
  expect(refused.err?.message).toContain(KEY_GONE_MARK);
  expect(existsSync(started) ? readFileSync(started, "utf8") : "").toBe(before);
  // The key is back: the same start goes through.
  writeFileSync(join(home.dir, "node", "gemini-key.json"), JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  try {
    expect((await launch("gk2")).result).toMatchObject({ ok: { kind: "launched" } });
    await until("the run to complete", () => summary("gk2")?.latestRun?.status === "completed");
  } finally {
    rmSync(join(home.dir, "node", "gemini-key.json"), { force: true });
  }
});

test("a Gemini lead at its individual quota ends limited until the reported reset without a network retry", async () => {
  const sessionId = "gemini-quota";
  const message = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 46h43m52s.";
  writeFileSync(join(home.dir, "node", "gemini-key.json"), JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  try {
    const before = Date.now();
    await ok("launch", { sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: `notice ${message}`, runId: "r1", role: "lead", profile: "gemini", model: "gemini-4-neon", effort: "high" });
    const run = await until("the quota refusal", () => {
      const latest = summary(sessionId)?.latestRun;
      return latest?.endedAt ? latest : undefined;
    });
    expect(service.store.item(sessionId, "node-retry-r1-1")).toBeUndefined();
    expect(run).toMatchObject({ end: "limited", failure: { class: "usage_limit", message, retries: 0 } });
    const resetFrom = Date.parse(run.failure!.resetAt!) - (46 * 3600 + 43 * 60 + 52) * 1000;
    expect(resetFrom).toBeGreaterThanOrEqual(before);
    expect(resetFrom).toBeLessThanOrEqual(Date.now());
  } finally {
    rmSync(join(home.dir, "node", "gemini-key.json"), { force: true });
  }
});

test("a run queued behind a waiting permission is preserved when the session dies or the watchdog interrupts it, and not after a person's Stop", async () => {
  writeFileSync(join(home.dir, "node", "gemini-key.json"), JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  const prompts = () =>
    readFileSync(agyLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((m) => m.method === "session/prompt")
      .map((m) => m.params?.prompt?.[0]?.text as string);
  try {
    // 1. Session dies (SIGTERM to our test's fake agy) while run 1 waits on a permission and run 2 is queued behind it.
    writeFileSync(agyLog, "");
    await ok("launch", {
      sessionId: "q-die",
      projectId: "p1",
      runtimeMode: "approval-required",
      workspace: { type: "root" },
      prompt: "cmd echo first",
      runId: "r1",
      role: "lead",
      profile: "gemini",
      model: "gemini-4-neon",
      effort: "high",
    });
    await until("waiting permission on q-die", () => summary("q-die")?.status === "waiting" && summary("q-die")?.pendingPermission?.requestId);
    expect(summary("q-die")?.leadModel).toBe("gemini-4-neon");
    const sent2 = await ok("send", { sessionId: "q-die", runId: "r2", text: "sign in again is broken" });
    expect(sent2).toMatchObject({ kind: "sent", queued: true });
    const pid = service.store.session("q-die")?.local.pid;
    expect(typeof pid).toBe("number");
    // Recovery wake respawns agy and delivers the queued message ahead of the cut-off wake, even when it comes the moment
    // the turn is told failed, before the dead process's exit is.
    const wake = Promise.withResolvers<unknown>();
    let woken = false;
    const update = service.update.bind(service);
    service.update = ((id: string, ...rest: [never]) => {
      const out = update(id, ...rest);
      if (id === "q-die" && !woken && service.store.run(id, "r1")?.status === "failed") {
        woken = true;
        wake.resolve(ok("send", { sessionId: "q-die", runId: "r3", text: "Your last turn was cut off. Carry on." }));
      }
      return out;
    }) as typeof service.update;
    process.kill(pid!, "SIGTERM");
    await wake.promise.finally(() => (service.update = update));
    await until("q-die recovery completes", () => summary("q-die")?.latestRun?.id === "r3" && summary("q-die")?.latestRun?.status === "completed");
    expect(service.store.session("q-die")?.local.unsent).toBeUndefined();
    expect(prompts().at(-1)).toContain("sign in again is broken");
    expect(prompts().at(-1)).toContain("Your last turn was cut off. Carry on.");

    // 2. Watchdog interrupt cancels the waiting run and withdraws the queued run without leaving a dangling queued run, preserving its text.
    writeFileSync(agyLog, "");
    await ok("launch", {
      sessionId: "q-wd",
      projectId: "p1",
      runtimeMode: "approval-required",
      workspace: { type: "root" },
      prompt: "cmd echo second",
      runId: "w1",
      role: "lead",
      profile: "gemini",
      model: "gemini-4-neon",
      effort: "high",
    });
    await until("waiting permission on q-wd", () => summary("q-wd")?.status === "waiting" && summary("q-wd")?.pendingPermission?.requestId);
    expect(await ok("send", { sessionId: "q-wd", runId: "w2", text: "queued during watchdog stall" })).toMatchObject({ kind: "sent", queued: true });
    await ok("interrupt", { sessionId: "q-wd", runId: "w1", reason: "watchdog" });
    await until("q-wd interrupted cleanly", () => summary("q-wd")?.status === "interrupted" && !summary("q-wd")?.activeRunId && !summary("q-wd")?.pendingPermission);
    expect(service.store.session("q-wd")?.local.unsent).toEqual(["queued during watchdog stall"]);
    await ok("send", { sessionId: "q-wd", runId: "w3", text: "Carry on after stall." });
    await until("q-wd recovery completes", () => summary("q-wd")?.latestRun?.id === "w3" && summary("q-wd")?.latestRun?.status === "completed");
    expect(prompts().at(-1)).toContain("queued during watchdog stall");
    expect(prompts().at(-1)).toContain("Carry on after stall.");

    // 3. Explicit person Stop does not replay the queued message on the next turn.
    writeFileSync(agyLog, "");
    await ok("launch", {
      sessionId: "q-stop",
      projectId: "p1",
      runtimeMode: "approval-required",
      workspace: { type: "root" },
      prompt: "cmd echo third",
      runId: "p1",
      role: "lead",
      profile: "gemini",
      model: "gemini-4-neon",
      effort: "high",
    });
    await until("waiting permission on q-stop", () => summary("q-stop")?.status === "waiting" && summary("q-stop")?.pendingPermission?.requestId);
    expect(await ok("send", { sessionId: "q-stop", runId: "p2", text: "withdrawn explicitly" })).toMatchObject({ kind: "sent", queued: true });
    expect(await ok("withdraw", { sessionId: "q-stop", runId: "p2" })).toEqual({ kind: "withdrawn", cancelled: true });
    expect(await ok("send", { sessionId: "q-stop", runId: "p3", text: "drop on person stop" })).toMatchObject({ kind: "sent", queued: true });
    await ok("interrupt", { sessionId: "q-stop", reason: "stopped by the person" });
    await until("q-stop interrupted cleanly", () => summary("q-stop")?.status === "interrupted" && !summary("q-stop")?.activeRunId);
    expect(service.store.session("q-stop")?.local.unsent).toBeUndefined();
  } finally {
    rmSync(join(home.dir, "node", "gemini-key.json"), { force: true });
    rmSync(agyLog, { force: true });
  }
});

test("an agent kept to a few tools, as a screen check's checker is, has every other tool refused on agy, even at full access", async () => {
  writeFileSync(join(home.dir, "node", "gemini-key.json"), JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  // What fleetd answered agy's permission asks (fake-agy logs every line it gets).
  const answered = () =>
    readFileSync(agyLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((m) => String(m.id).startsWith("perm-"))
      .map((m) => m.result?.outcome?.optionId as string);
  const run = async (sessionId: string, only: boolean) => {
    writeFileSync(agyLog, "");
    await ok("launch", {
      sessionId,
      projectId: "p1",
      runtimeMode: "full-access",
      workspace: { type: "root" },
      prompt: "cmd cat app/desktop/src/main/index.ts",
      runId: `${sessionId}-1`,
      profile: "gemini",
      model: "gemini-4-neon",
      effort: "high",
      ...(only ? { allowedTools: ["mcp__fleetd__session_start", "mcp__fleetd__desktop", "mcp__fleetd__session_end", "mcp__fleetd__report"], allowedOnly: true } : {}),
    });
    await until(`${sessionId}'s turn ends`, () => summary(sessionId)?.latestRun?.status === "completed");
    return answered();
  };
  try {
    expect(await run("all-tools", false)).toEqual(["allow"]);
    expect(await run("four-tools", true)).toEqual(["deny"]);
  } finally {
    rmSync(join(home.dir, "node", "gemini-key.json"), { force: true });
    rmSync(agyLog, { force: true });
  }
});

test.skipIf(process.platform !== "linux")("helpers that the browser, the phone and a test screen leave running hold no wait after the turn", async () => {
  const id = "tool-daemons";
  const key = join(home.dir, "node", "gemini-key.json");
  const helpers = join(repo, "helpers");
  writeFileSync(key, JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  try {
    await ok("launch", { sessionId: id, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: id, runId: "r1", role: "worker", profile: "gemini", model: "gemini-4-neon", effort: "high" });
    await until("the turn to complete", () => summary(id)?.latestRun?.status === "completed");
    const pids = readFileSync(join(helpers, "up"), "utf8").trim().split("\n").map(Number);
    expect(pids).toHaveLength(6);
    for (const pid of pids) expect(process.kill(pid, 0)).toBe(true);
    expect(summary(id)?.watching).toBeUndefined();
    expect(summary(id)?.watchingUntil).toBeUndefined();
  } finally {
    await ok("stop", { sessionId: id });
    for (const path of [key, helpers]) rmSync(path, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")("a finished writer's worktree goes with the helpers it left, but not while a command it left still runs and wakes it", async () => {
  const id = "left-helpers";
  const key = join(home.dir, "node", "gemini-key.json");
  writeFileSync(key, JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  const remove = () => call("stop", { sessionId: id, removeWorktree: true });
  const alive = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };
  try {
    const agent = { projectId: "p1", runtimeMode: "full-access", role: "worker", profile: "gemini", model: "gemini-4-neon", effort: "high" };
    await ok("launch", { ...agent, sessionId: id, workspace: { type: "worktree", baseRef: "main", branch: "fleetd/left-helpers" }, prompt: "tool-daemons", runId: "r1" });
    await until("the turn that leaves the helpers", () => service.store.runs(id)[0]?.status === "completed");
    const path = summary(id)!.worktreePath!;
    const helpers = readFileSync(join(path, "helpers", "up"), "utf8").trim().split("\n").map(Number);
    expect(helpers).toHaveLength(6);
    rmSync(join(path, "helpers"), { recursive: true });
    expect(Bun.spawnSync(["mkfifo", join(path, "ready"), join(path, "release")]).exitCode).toBe(0);
    await ok("send", { sessionId: id, runId: "r2", text: "detached-check" });
    await until("the turn that leaves a command", () => service.store.runs(id)[1]?.status === "completed");
    expect((await remove()).result).toMatchObject({ err: { message: expect.stringContaining("a command is still using its home") } });
    expect(helpers.every(alive)).toBe(true);
    writeFileSync(join(path, "release"), "done\n");
    await until("the command's end to wake its agent", () => service.store.runs(id)[2]?.status === "completed");
    expect((await remove()).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(false);
    expect(helpers.some(alive)).toBe(false);
  } finally {
    await ok("stop", { sessionId: id });
    rmSync(key, { force: true });
  }
});

// The node's launch of a session on an Antigravity profile, end to end: the session service starts fleetd's own
// session host (src/main.ts session-host), which drives the stand-in agent (./fake-agy.ts) over ACP. What reaches agy
// (its argv, environment and ACP spec: model, thinking level, MCP servers, fences), a turn through to the thread, and
// the refusal of a hosted sandbox.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionService, type SessionConfig } from "../../src/node/sessions/index.ts";
import { ACCOUNT_MOVED_NOTE, SIGNED_OUT_NOTE } from "../../src/shared/key_fallback.ts";
import { KEY_GONE_MARK, signedOutRefusal } from "../../src/shared/sessions.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, until as waitFor } from "./session-kit.ts";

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
        compactAt: JSON.parse(readFileSync(join(home.dir, "node", "sessions", id, "acp.json"), "utf8")).compactAt,
        env: start.env,
      };
    };
    const r4 = await run("g4");
    expect(r4.auth).toEqual(["gemini-api-key", "team-key", "https://gw.devbox.example"]);
    // Workspace Gemini key and endpoint do not leak into shell commands when the bot hasn't set them.
    expect(shellOf(r4.env, ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL"])).toEqual([undefined, undefined]);
    // A writer's agy compacts at 200k, as Claude's writers do, not past 540k as `agy acp` does by itself: its host
    // sends agy's `/compact` at that size (host/acp.ts), and agy is told the size too, should it read it.
    expect(r4.compactAt).toBe(200_000);
    expect(r4.env.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("200000");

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

test("a person's own Google sign-in runs their agents in its folder, never the team's key, and none held fails the start", async () => {
  writeFileSync(join(home.dir, "node", "gemini-key.json"), JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  writeFileSync(signin, "");
  const mine = join(home.dir, "node", "model-accounts", "google", "p_bbbbbbbb");
  const launch = (id: string) =>
    call("launch", { sessionId: id, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1", role: "worker", profile: "gemini", model: "gemini-4-argon", effort: "high", modelAccount: { provider: "google", account: { kind: "person", personId: "p_bbbbbbbb" } } });
  try {
    // Not on this machine: it fails rather than run on the machine's own sign-in or the team's key.
    const before = existsSync(started) ? readFileSync(started, "utf8") : "";
    expect((await launch("g7")).result).toMatchObject({ err: { message: expect.stringContaining("The Google sign-in this agent ran on was removed") } });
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

test("a person's Google plan at its limit goes on on the team's key in a new conversation, even when the bot sets GEMINI_API_KEY", async () => {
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

    // A bot's own GEMINI_API_KEY is for shell commands only, so the person's plan still runs and still falls back to the team key.
    await ok("project_env", { projectId: "p1", set: [{ name: "GEMINI_API_KEY", value: "bot-key" }], remove: [] });
    await launch("gl2");
    expect((await ended("gl2")).status).toBe("completed");
    expect(summary("gl2")?.keyFallback).toMatchObject({ provider: "google", personId: "p_bbbbbbbb" });
    expect(JSON.parse(readFileSync(started, "utf8")).env.GEMINI_API_KEY).toBe("team-key");
  } finally {
    await ok("project_env", { projectId: "p1", set: [], remove: ["GEMINI_API_KEY"] });
    rmSync(join(home.dir, "node", "gemini-key.json"), { force: true });
    rmSync(join(home.dir, "node", "model-accounts"), { recursive: true, force: true });
  }
});

test("an agent whose person removed their Google sign-in goes on on the team's key at its next turn, with its brief, and says so", async () => {
  writeFileSync(join(home.dir, "node", "gemini-key.json"), JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  writeFileSync(signin, "");
  const mine = join(home.dir, "node", "model-accounts", "google", "p_bbbbbbbb");
  const token = join(mine, "antigravity-cli", "antigravity-oauth-token");
  mkdirSync(join(mine, "antigravity-cli"), { recursive: true });
  writeFileSync(token, JSON.stringify({ token: { refresh_token: "r" } }), { mode: 0o600 });
  const prompts = () =>
    readFileSync(agyLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((m) => m.method === "session/prompt")
      .map((m) => m.params?.prompt?.[0]?.text as string);
  try {
    await ok("launch", { sessionId: "gs1", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "build the thing", runId: "r1", role: "worker", profile: "gemini", model: "gemini-4-argon", effort: "high", keyFallback: true, modelAccount: { provider: "google", account: { kind: "person", personId: "p_bbbbbbbb" } } });
    await until("the first run to complete", () => summary("gs1")?.latestRun?.status === "completed");
    expect(JSON.parse(readFileSync(started, "utf8")).argv).toEqual(["acp", "--gemini-dir", mine]);
    // The person signs out between turns, its agy still running: its next turn starts a new one.
    rmSync(token);
    writeFileSync(agyLog, "");
    await ok("send", { sessionId: "gs1", runId: "r2", text: "carry on" });
    await until("the second run to complete", () => (summary("gs1")?.latestRun?.id === "r2" && summary("gs1")?.latestRun?.status === "completed" ? true : undefined));
    const start = JSON.parse(readFileSync(started, "utf8"));
    expect(start.argv).not.toContain(mine);
    expect(start.env.GEMINI_API_KEY).toBe("team-key");
    expect(summary("gs1")?.keyFallback).toMatchObject({ provider: "google", personId: "p_bbbbbbbb", why: "signed_out" });
    expect(service.store.session("gs1")?.local.modelAccount).toEqual({ provider: "google", account: { kind: "hub" } });
    // A new conversation, told why, with its brief ahead of the message.
    const [said] = prompts();
    expect(said).toContain(SIGNED_OUT_NOTE);
    expect(said).toContain("build the thing");
    expect(said).toContain("carry on");
  } finally {
    rmSync(join(home.dir, "node", "gemini-key.json"), { force: true });
    rmSync(join(home.dir, "node", "model-accounts"), { recursive: true, force: true });
  }
});

test("a lead's turn for another person runs on that person's Google sign-in, in a new conversation told why with its brief", async () => {
  writeFileSync(signin, "");
  const folder = (id: string) => join(home.dir, "node", "model-accounts", "google", id);
  const accountId = `p_bbbbbbbb.${"a".repeat(32)}`;
  for (const id of ["p_aaaaaaaa", "p_bbbbbbbb", accountId]) {
    mkdirSync(join(folder(id), "antigravity-cli"), { recursive: true });
    writeFileSync(join(folder(id), "antigravity-cli", "antigravity-oauth-token"), JSON.stringify({ token: { refresh_token: "r" } }), { mode: 0o600 });
  }
  const google = (id: string) => ({ provider: "google", account: { kind: "person", personId: id } });
  const prompts = () =>
    readFileSync(agyLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      .filter((m) => m.method === "session/prompt").map((m) => m.params?.prompt?.[0]?.text as string);
  const done = (run: string) => () => (summary("gm1")?.latestRun?.id === run && summary("gm1")?.latestRun?.status === "completed" ? true : undefined);
  try {
    await ok("launch", { sessionId: "gm1", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "lead the bot", runId: "r1", role: "lead", profile: "gemini", model: "gemini-4-argon", effort: "high", modelAccount: google("p_aaaaaaaa") });
    await until("Ada's turn", done("r1"));
    expect(JSON.parse(readFileSync(started, "utf8")).argv).toEqual(["acp", "--gemini-dir", folder("p_aaaaaaaa")]);
    // Bo's turn: the process on Ada's sign-in ends between turns, and his runs on his, in a new conversation.
    writeFileSync(agyLog, "");
    await ok("send", { sessionId: "gm1", runId: "r2", text: "Bo asks", modelAccount: google("p_bbbbbbbb") });
    await until("Bo's turn", done("r2"));
    expect(JSON.parse(readFileSync(started, "utf8")).argv).toEqual(["acp", "--gemini-dir", folder("p_bbbbbbbb")]);
    expect(service.store.session("gm1")?.local.modelAccount).toEqual(google("p_bbbbbbbb"));
    const [said] = prompts();
    expect(said).toContain(ACCOUNT_MOVED_NOTE);
    expect(said).toContain("lead the bot");
    expect(said).toContain("Bo asks");
    // His next turn goes on in the same conversation, with no note.
    writeFileSync(agyLog, "");
    await ok("send", { sessionId: "gm1", runId: "r3", text: "Bo again", modelAccount: google("p_bbbbbbbb") });
    await until("Bo's next turn", done("r3"));
    expect(prompts()).toEqual(["Bo again"]);
    await ok("send", { sessionId: "gm1", runId: "limited", text: "limit-once: change the invoice date", modelAccount: google("p_bbbbbbbb") });
    await until("the follow-up to hit a limit", () => summary("gm1")?.latestRun?.failure?.class === "usage_limit" ? true : undefined);
    writeFileSync(agyLog, "");
    await ok("send", { sessionId: "gm1", runId: "r4", text: "continue", usageRetry: true, modelAccount: { provider: "google", account: { kind: "person", personId: "p_bbbbbbbb", accountId } } });
    await until("Bo's turn on his second sign-in", done("r4"));
    expect(prompts()[0]).toContain("lead the bot");
    expect(prompts()[0]).toContain("change the invoice date");
    expect(JSON.parse(readFileSync(started, "utf8")).argv).toEqual(["acp", "--gemini-dir", folder(accountId)]);
    expect(summary("gm1")?.usageAccount).toBe(`google:${accountId}`);
    await ok("stop", { sessionId: "gm1" });
  } finally {
    rmSync(join(home.dir, "node", "model-accounts"), { recursive: true, force: true });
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

test("Bo's send while the lead still starts ahead on Ada's sign-in moves it to his first, and his later turns stay there", async () => {
  const { folder, google, prompts, done, on } = twoSignins("ga1");
  try {
    await ok("launch", { sessionId: "ga1", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "lead the bot", runId: "r1", ahead: true, role: "lead", profile: "gemini", model: "gemini-4-argon", effort: "high", modelAccount: google("p_aaaaaaaa") });
    writeFileSync(agyLog, "");
    await ok("send", { sessionId: "ga1", runId: "r2", text: "Bo asks", modelAccount: google("p_bbbbbbbb") });
    await until("Bo's turn", done("r2"));
    expect(on()).toEqual(["acp", "--gemini-dir", folder("p_bbbbbbbb")]);
    writeFileSync(agyLog, "");
    await ok("send", { sessionId: "ga1", runId: "r3", text: "Bo asks again", modelAccount: google("p_bbbbbbbb") });
    await until("Bo's next turn", done("r3"));
    expect(on()).toEqual(["acp", "--gemini-dir", folder("p_bbbbbbbb")]);
    expect(prompts()).toEqual(["Bo asks again"]);
    await ok("stop", { sessionId: "ga1" });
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

test("a turn agy ends on its network notice (its tries at the endpoint ran out) is tried again by the node, not finished", async () => {
  writeFileSync(join(home.dir, "node", "gemini-key.json"), JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  try {
    await ok("launch", { sessionId: "gn1", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "drop-once", runId: "r1", role: "worker", profile: "gemini", model: "gemini-4-argon", effort: "high" });
    const retry = await until("the node's retry", () => service.store.item("gn1", "node-retry-r1-1"));
    expect(retry.kind).toMatchObject({ type: "node_retry", attempt: 1, reason: { class: "network", message: "There was a network issue connecting to the server, please try again." } });
    await until("the run to complete", () => (summary("gn1")?.latestRun?.status === "completed" ? true : undefined));
    expect(summary("gn1")?.latestRun?.id).toBe("r1");
    // The same conversation goes on: agy got the node's word to carry on, not a new session.
    const sent = readFileSync(agyLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const prompts = sent.filter((m) => m.method === "session/prompt").map((m) => m.params.prompt[0].text);
    expect(prompts.slice(-2)).toEqual(["drop-once", "Continue where you left off."]);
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

test("Google keeps the earlier input when a boundary steer continues its turn, not after Send Now", async () => {
  const sessionId = "devbox-steers";
  writeFileSync(join(home.dir, "node", "gemini-key.json"), JSON.stringify({ value: "team-key" }), { mode: 0o600 });
  try {
    await ok("launch", { sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hang", runId: "first", role: "lead", profile: "gemini", model: "gemini-4-neon", effort: "high" });
    await until("the first turn", () => summary(sessionId)?.latestRun?.status === "running");
    await ok("send", { sessionId, runId: "step", mode: "boundary", text: "hang" });
    await until("the boundary steer", () => summary(sessionId)?.activeRunId === "step" && summary(sessionId)?.latestRun?.status === "running");
    expect(service.store.runs(sessionId)[0]).toMatchObject({ end: "superseded", supersededBy: "step" });
    expect(summary(sessionId)?.turnRunIds).toEqual(["first", "step"]);
    await ok("send", { sessionId, runId: "fresh", mode: "now", text: "hang" });
    await until("the fresh turn", () => summary(sessionId)?.activeRunId === "fresh" && summary(sessionId)?.latestRun?.status === "running");
    expect(summary(sessionId)?.turnRunIds ?? [summary(sessionId)?.activeRunId]).toEqual(["fresh"]);
  } finally {
    await ok("stop", { sessionId });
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
    process.kill(pid!, "SIGTERM");
    await until("q-die exits waiting", () => summary("q-die")?.status === "failed" && !summary("q-die")?.pendingPermission);
    expect(service.store.session("q-die")?.local.unsent).toEqual(["sign in again is broken"]);

    // Recovery wake respawns agy and delivers the queued message ahead of the cut-off wake.
    await ok("send", { sessionId: "q-die", runId: "r3", text: "Your last turn was cut off. Carry on." });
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

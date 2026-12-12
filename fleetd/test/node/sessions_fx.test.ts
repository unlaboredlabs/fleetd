// The node's launch of a session on an OpenAI profile, end to end: the session service starts fleetd's own session host,
// which drives the stand-in fx (./fake-fx.ts) over ACP. Which account fx gets: the workspace's key in a home of the
// session's own, or a person's ChatGPT sign-in in their folder, never the other's credential and never the machine's.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionService, type SessionConfig } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { KEY_TEXT, SIGNIN_TEXT } from "../../src/node/runner/fx_spec.ts";
import { deliverOrderVar } from "../../src/node/secrets/env.ts";
import { gitRepo, hubCalls, until as waitFor } from "./session-kit.ts";

const home = tempHome();
const repo = join(home.dir, "repo");
const started = join(home.dir, "fx-start.json");
const node = join(home.dir, "node");
let service: SessionService;
setDefaultTimeout(60_000);

const config = (): SessionConfig => ({
  home: node,
  claudeEnv: join(home.dir, "claude.env"),
  // The machine's own OpenAI key, which no session takes; and where the stand-in writes what it got.
  baseEnv: { HOME: home.dir, PATH: process.env.PATH ?? "/usr/bin:/bin", OPENAI_API_KEY: "machine-key", FX_START: started },
  claudeBin: "/bin/true",
  fleetd: [process.execPath, join(import.meta.dir, "../../src/main.ts")],
  retryScheduleMs: [50, 50, 50],
  idleReapMs: 60_000,
});
const { call } = hubCalls(() => service);
const until = <T>(what: string, fn: () => T | undefined, ms = 30_000) => waitFor(what, fn, ms);
const summary = (id: string) => service.store.session(id)?.summary;
const launch = (id: string, extra: Record<string, unknown> = {}) =>
  call("launch", { sessionId: id, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1", role: "worker", profile: "gpt", model: "gpt-6-luna", effort: "low", ...extra });
const start = () => JSON.parse(readFileSync(started, "utf8")) as { argv: string[]; env: Record<string, string> };

beforeAll(async () => {
  gitRepo(repo);
  const bin = join(home.dir, "fx");
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "fake-fx.ts")}' "$@"\n`);
  chmodSync(bin, 0o755);
  process.env.FLEETD_FX_BIN = bin;
  service = await SessionService.start(config());
  service.attach(() => {});
  await call("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
  writeFileSync(join(node, "openai-key.json"), JSON.stringify({ value: "team-key" }), { mode: 0o600 });
});
afterAll(async () => {
  await service.stopAll();
  delete process.env.FLEETD_FX_BIN;
  home.done();
});

test("the workspace's OpenAI key runs fx through the host's relay, never in fx's environment, while a bot's OPENAI_API_KEY reaches shell commands only", async () => {
  await call("project_env", {
    projectId: "p1",
    set: [
      { name: "OPENAI_API_KEY", value: "bot-openai-key" },
      { name: "OPENAI_BASE_URL", value: "https://bot.devbox.example/v1" },
      { name: "DATABASE_URL", value: "postgres://bot-prod/db" },
    ],
    remove: [],
  });
  try {
    expect((await launch("k1", { modelAccount: { provider: "openai", account: { kind: "hub" } } })).result).toMatchObject({ ok: { kind: "launched" } });
    await until("the run to complete", () => summary("k1")?.latestRun?.status === "completed");
    const { argv, env } = start();
    const fxHome = join(node, "sessions", "k1", "fx");
    expect(argv).toEqual(["acp", "--ask", "--model", "gpt-6-luna"]);
    // fx starts without the workspace's key, under any name: its shell commands inherit what it starts with.
    expect(env.FLEETD_FX_API_KEY).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain("team-key");
    expect(env).toMatchObject({ OPENAI_API_KEY: "bot-openai-key", OPENAI_BASE_URL: "https://bot.devbox.example/v1", DATABASE_URL: "postgres://bot-prod/db", FX_HOME: fxHome, FX_PROVIDER: "openai", FX_AUTO_UPGRADE: "0" });
    // fx runs commands via `zsh -f` (which ignores BASH_ENV), so BASH_ENV must stay unset; otherwise the first
    // child `bash` process or `#!/bin/bash` script sources env.sh and clobbers per-command env overrides.
    expect(env.BASH_ENV).toBeUndefined();
    expect(env.CLAUDE_ENV_FILE).toBeUndefined();
    const child = spawnSync("bash", ["-c", 'printf "%s|%s" "$DATABASE_URL" "$OPENAI_API_KEY"'], {
      env: { ...env, DATABASE_URL: "postgres://localhost/test", OPENAI_API_KEY: "override-key" },
      encoding: "utf8",
    });
    expect(child.status).toBe(0);
    expect(child.stdout).toBe("postgres://localhost/test|override-key");
    // fx refuses a home others can write to; its settings name the host's relay to OpenAI, which holds the key.
    expect(statSync(fxHome).mode & 0o777).toBe(0o700);
    const settings = readFileSync(join(fxHome, "settings.json"), "utf8");
    expect(settings).not.toContain("team-key");
    expect(statSync(join(fxHome, "settings.json")).mode & 0o777).toBe(0o600);
    expect(JSON.parse(settings).providers.openai).toMatchObject({ base_url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}$/), auth: { type: "none" } });
  } finally {
    await call("project_env", { projectId: "p1", set: [], remove: ["OPENAI_API_KEY", "OPENAI_BASE_URL", "DATABASE_URL"] });
  }
});

test("a person's ChatGPT sign-in runs their agents in its folder without the workspace's key; none held fails the start", async () => {
  const mine = join(node, "model-accounts", "openai", "p_bbbbbbbb");
  const on = { modelAccount: { provider: "openai", account: { kind: "person", personId: "p_bbbbbbbb" } } };
  try {
    // Not on this machine: it fails rather than run on the machine's own sign-in or the workspace's key.
    const before = existsSync(started) ? readFileSync(started, "utf8") : "";
    const gone = expect.stringContaining("The ChatGPT sign-in this agent ran on was removed");
    expect((await launch("s1", on)).result).toMatchObject({ err: { message: gone } });
    expect(existsSync(started) ? readFileSync(started, "utf8") : "").toBe(before);
    // Its run reads as a sign-in gone, which the workspace waits on for a sign-in or key, not as a failure of its own.
    await until("the run to fail", () => (summary("s1")?.latestRun?.status === "failed" ? true : undefined));
    expect(service.store.runs("s1").find((r) => r.id === "r1")?.failure).toMatchObject({ class: "signed_out", message: gone });
    mkdirSync(mine, { recursive: true, mode: 0o700 });
    writeFileSync(join(mine, "chatgpt-auth.json"), JSON.stringify({ access_token: "a", refresh_token: "r", account_id: "acct-1", expires_at_ms: Date.now() + 3_600_000, version: 1 }), { mode: 0o600 });
    expect((await launch("s2", on)).result).toMatchObject({ ok: { kind: "launched" } });
    await until("the run to complete", () => summary("s2")?.latestRun?.status === "completed");
    const { env } = start();
    expect(env.FX_HOME).toBe(mine);
    expect(env.FX_PROVIDER).toBe("codex");
    expect(env.FLEETD_FX_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(existsSync(join(mine, "settings.json"))).toBe(false);
  } finally {
    rmSync(join(node, "model-accounts"), { recursive: true, force: true });
  }
});

test("OpenAI refusing the key fails the turn in plain words, leaves the machine's Claude login alone, and the next message still runs", async () => {
  const hub = { modelAccount: { provider: "openai", account: { kind: "hub" } } };
  expect((await launch("b1", { ...hub, prompt: "badkey" })).result).toMatchObject({ ok: { kind: "launched" } });
  await until("the turn to fail", () => (summary("b1")?.latestRun?.status === "failed" ? true : undefined));
  expect(service.store.runs("b1").find((r) => r.id === "r1")).toMatchObject({ failure: { class: "auth", message: expect.stringContaining(KEY_TEXT) } });
  expect(((await call("runner_info", {})).result as { ok: { login: string } }).ok.login).not.toBe("logged_out");
  // The key saved again: the next message runs on a fresh fx, not cut short by the refused one's going.
  expect((await call("send", { sessionId: "b1", runId: "r2", text: "hi" })).result).toMatchObject({ ok: {} });
  await until("the next turn to complete", () => (service.store.runs("b1").find((r) => r.id === "r2")?.status === "completed" ? true : undefined));
});

test("a busy lead's run and transcript follow the person ahead of queued wakes, then the wakes in order", async () => {
  const id = "busy-lead";
  const resume = join(home.dir, "resume");
  const answer = join(home.dir, "answer");
  const runs = () => service.store.runs(id);
  expect((await launch(id, { role: "lead", prompt: `until ${resume}`, modelAccount: { provider: "openai", account: { kind: "hub" } } })).result).toMatchObject({ ok: { kind: "launched" } });
  await until("the first turn", () => summary(id)?.latestRun?.status === "running");
  for (const runId of ["wake1", "wake2", "person", "person"]) {
    const prompt = runId === "person" ? { text: `until ${answer}`, mode: "boundary" } : { text: "hi" };
    expect((await call("send", { sessionId: id, runId, ...prompt })).result).toMatchObject({ ok: { queued: true } });
  }
  writeFileSync(resume, "");
  await until("the person's question", () => runs().some((r) => r.id === "person" && r.status === "running"));
  const active = summary(id)?.activeRunId;
  const waiting = runs().filter((r) => r.status === "queued").map((r) => r.id);
  writeFileSync(answer, "");
  await until("all the turns", () => runs().every((r) => r.status === "completed"));
  expect(active).toBe("person");
  expect(waiting).toEqual(["wake1", "wake2"]);
  expect(summary(id)?.latestRun?.id).toBe("wake2");
  expect(service.store.newestMessages(id, 50)[0].filter((m) => m.role === "assistant").map((m) => m.runId)).toEqual(["r1", "person", "wake1", "wake2"]);
});

test("fx replacement keeps the first question ahead of waiting wakes and later steers, even across node adoption", async () => {
  const id = "replace";
  const gate = join(home.dir, "replace-gate");
  const runs = () => service.store.runs(id);
  const send = async (runId: string, text = "hi") => {
    const mode = runId.startsWith("person") ? "boundary" : "plain";
    expect((await call("send", { sessionId: id, runId, text, mode })).result).toMatchObject({ ok: { queued: true } });
  };
  await launch(id, { role: "lead", prompt: "sneak", modelAccount: { provider: "openai", account: { kind: "hub" } } });
  await until("the subagent turn", () => summary(id)?.latestRun?.status === "running");
  await send("wake1");
  await send("wake2");
  await send("person1", `until ${gate}`);
  await send("person2");
  await until("the resent question", () => runs().some((r) => r.id === "person1" && r.status === "running"));
  const waiting = runs().filter((r) => r.status === "queued").map((r) => r.id);
  const pid = service.store.session(id)?.local.pid;
  await service.shutdown();
  service = await SessionService.start(config());
  service.attach(() => {});
  expect(service.store.session(id)?.local.pid).toBe(pid);
  expect(summary(id)?.activeRunId).toBe("person1");
  await send("person3");
  await send("person2"); // same id: still queued, not sent twice
  writeFileSync(gate, "");
  await until("all queued turns", () => runs().every((r) => r.status === "completed" || r.status === "failed"), 5000);
  expect(waiting).toEqual(["wake1", "wake2", "person2"]);
  const order = ["person1", "person2", "person3", "wake1", "wake2"];
  expect(runs().filter((r) => r.status === "completed").map((r) => r.id)).toEqual(order);
  expect(service.store.newestMessages(id, 50)[0].filter((m) => m.role === "assistant").map((m) => m.runId)).toEqual(order);
});

test("a waiting wake still gets its turn after three passes across repeated fx replacements", async () => {
  const id = "replace-fair";
  const gate = join(home.dir, "replace-fair-gate");
  const runs = () => service.store.runs(id);
  await launch(id, { role: "lead", prompt: `until ${gate}`, modelAccount: { provider: "openai", account: { kind: "hub" } } });
  await until("the first turn", () => summary(id)?.latestRun?.status === "running");
  for (const runId of ["wake1", "wake2", "p1", "p2", "p3", "p4", "p5", "p6", "p7"]) {
    const mode = runId.startsWith("p") ? "boundary" : "plain";
    const text = runId === "p2" || runId === "p5" ? "sneak" : "hi";
    expect((await call("send", { sessionId: id, runId, mode, text })).result).toMatchObject({ ok: { queued: true } });
  }
  writeFileSync(gate, "");
  await until("every queued turn", () => runs().every((r) => r.status === "completed" || r.status === "failed"));
  expect(runs().filter((r) => r.status === "failed").map((r) => r.id)).toEqual(["p2", "p5"]);
  expect(runs().map((r) => r.id)).toEqual(["r1", "p1", "p2", "p3", "wake1", "p4", "p5", "p6", "wake2", "p7"]);
});

test("messages sent while fx ran its own subagent go to a new fx at once, and run as sent, never failed", async () => {
  const hub = { modelAccount: { provider: "openai", account: { kind: "hub" } } };
  expect((await launch("q1", { ...hub, prompt: "sneak" })).result).toMatchObject({ ok: { kind: "launched" } });
  await until("the subagent turn to run", () => (summary("q1")?.latestRun?.status === "running" ? true : undefined));
  // Sent while that turn still runs: it waits behind it, and fx's process ends with that turn (host/acp.ts).
  for (const runId of ["r2", "r3"]) expect((await call("send", { sessionId: "q1", runId, text: "hi" })).result).toMatchObject({ ok: {} });
  const seen = new Set<string>();
  await until("the waiting messages to complete", () => {
    const statuses = ["r2", "r3"].map((runId) => service.store.runs("q1").find((r) => r.id === runId)?.status);
    for (const status of statuses) if (status) seen.add(status);
    return statuses.every((status) => status === "completed") ? true : undefined;
  });
  expect(service.store.runs("q1").find((r) => r.id === "r1")).toMatchObject({ status: "failed", failure: { message: expect.stringContaining("subagent") } });
  expect(seen.has("failed")).toBe(false);
  // In the order sent.
  const [r2, r3] = ["r2", "r3"].map((runId) => service.store.runs("q1").find((r) => r.id === runId)!);
  expect(Date.parse(r2!.endedAt!)).toBeLessThanOrEqual(Date.parse(r3!.startedAt!));
});

test("a message waiting behind two subagent turns in a row still runs; one withdrawn after its resend is withdrawn", async () => {
  const hub = { modelAccount: { provider: "openai", account: { kind: "hub" } } };
  const run = (id: string, runId: string) => service.store.runs(id).find((r) => r.id === runId);
  // The first message resent also runs a subagent: the one behind it goes to a third fx, not failed.
  expect((await launch("q2", { ...hub, prompt: "sneak" })).result).toMatchObject({ ok: { kind: "launched" } });
  await until("the subagent turn to run", () => (summary("q2")?.latestRun?.status === "running" ? true : undefined));
  for (const [runId, text] of [["r2", "sneak"], ["r3", "hi"]]) expect((await call("send", { sessionId: "q2", runId, text })).result).toMatchObject({ ok: {} });
  await until("the last message to end", () => (["completed", "failed"].includes(run("q2", "r3")?.status ?? "") ? true : undefined));
  expect(run("q2", "r2")).toMatchObject({ status: "failed", failure: { message: expect.stringContaining("subagent") } });
  expect(run("q2", "r3")?.status).toBe("completed");
  // Withdrawn while it waits, resent, behind a message the new fx runs: it never runs.
  const gate = join(home.dir, "q3-gate");
  expect((await launch("q3", { ...hub, prompt: "sneak" })).result).toMatchObject({ ok: { kind: "launched" } });
  await until("the subagent turn to run", () => (summary("q3")?.latestRun?.status === "running" ? true : undefined));
  for (const [runId, text] of [["r2", `until ${gate}`], ["r3", "hi"]]) expect((await call("send", { sessionId: "q3", runId, text })).result).toMatchObject({ ok: {} });
  await until("the resent message to run in the new fx", () => (run("q3", "r2")?.status === "running" ? true : undefined));
  expect((await call("withdraw", { sessionId: "q3", runId: "r3" })).result).toEqual({ ok: { kind: "withdrawn", cancelled: true } });
  writeFileSync(gate, "");
  await until("the running message to complete", () => (run("q3", "r2")?.status === "completed" ? true : undefined));
  await Bun.sleep(500);
  expect(run("q3", "r3")?.status).not.toBe("completed");
});

test("fx refusing to start for want of a ChatGPT sign-in fails the turn as one, in plain words, not as fx going away", async () => {
  const signedOut = { ...config(), baseEnv: { ...config().baseEnv, FX_SIGNED_OUT: "1" } };
  const other = await SessionService.start({ ...signedOut, home: join(home.dir, "node-out") });
  other.attach(() => {});
  try {
    const { call: on } = hubCalls(() => other);
    await on("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
    const out = await on("launch", { sessionId: "o1", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hi", runId: "r1", role: "worker", profile: "gpt", model: "gpt-6-luna", effort: "low" });
    expect(out.result).toMatchObject({ ok: { kind: "launched" } });
    await until("the run to fail", () => (other.store.session("o1")?.summary.latestRun?.status === "failed" ? true : undefined));
    expect(other.store.runs("o1").find((r) => r.id === "r1")?.failure).toMatchObject({ class: "auth", message: expect.stringContaining(SIGNIN_TEXT) });
    // A lead's session starts before its first message, and fx goes as soon as it refuses: that message fails the same.
    const ahead = await on("launch", { sessionId: "o2", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "you lead", ahead: true, role: "lead", profile: "gpt", model: "gpt-6-luna", effort: "low" });
    expect(ahead.result).toMatchObject({ ok: { kind: "launched" } });
    await Bun.sleep(1500);
    expect((await on("send", { sessionId: "o2", runId: "r2", text: "hi" })).result).toMatchObject({ ok: {} });
    await until("the message to fail", () => (other.store.runs("o2").find((r) => r.id === "r2")?.status === "failed" ? true : undefined));
    expect(other.store.runs("o2").find((r) => r.id === "r2")?.failure).toMatchObject({ class: "auth", message: expect.stringContaining(SIGNIN_TEXT) });
  } finally {
    await other.stopAll();
  }
});

test("an fx agent's git takes its order's GitHub token as renewed after fx started, not the one fx was spawned with", async () => {
  deliverOrderVar(node, "p1", "W7", "GH_TOKEN", new TextEncoder().encode("ghs_at_spawn"));
  expect((await launch("t1", { orderId: "W7", modelAccount: { provider: "openai", account: { kind: "hub" } } })).result).toMatchObject({ ok: { kind: "launched" } });
  await until("the run to complete", () => summary("t1")?.latestRun?.status === "completed");
  const { env } = start();
  // fx runs each command with its own environment (under `zsh -f`, which sources nothing): what git sees there.
  const gitSees = () => {
    const out = spawnSync("git", ["-c", 'alias.token=!printf "%s" "$GH_TOKEN"', "token"], { cwd: repo, env, encoding: "utf8" });
    expect(out.stderr).toBe("");
    return out.stdout;
  };
  expect(gitSees()).toBe("ghs_at_spawn");
  // The hub renews the order's token an hour on (an App token's life), while the same fx runs on.
  deliverOrderVar(node, "p1", "W7", "GH_TOKEN", new TextEncoder().encode("ghs_renewed"));
  expect(gitSees()).toBe("ghs_renewed");
});

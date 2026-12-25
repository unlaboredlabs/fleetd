// Env vars from the vault reach agents' sessions as today's did (vault-design §4.4): the hub delivers a project's
// variables with `project_env` and an order's with an `order:` sink's `secret_deliver`, each secret sealed to this
// node, and the node gives them to each claude it starts by today's scoping: a project's to its sessions, an order's
// only to that order's (in place of the project's of the same name), none to another project's. A secret one is masked
// in what the session reports, and the node keeps no copy of a value beyond its own 0600 files and the claude's
// environment.
import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadOrCreateBoxKey, NodeBoxKey } from "../../src/node/identity.ts";
import { startupCleanups } from "../../src/node/index.ts";
import { liveSessionMasker } from "../../src/node/mask_output.ts";
import * as installation from "../../src/node/runner/codex_install.ts";
import { deliverSecret } from "../../src/node/secrets/index.ts";
import { sessionVarsPath } from "../../src/node/secrets/env.ts";
import { named } from "../../src/node/sandbox/remote/files.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sealer, sessionConfig, until } from "./session-kit.ts";

setDefaultTimeout(30_000);
const home = tempHome();
const nodeHome = join(home.dir, "node");
const repo = join(home.dir, "repo");
const boxKey = loadOrCreateBoxKey(nodeHome);
const sealed = sealer(boxKey);
let service: SessionService;
const { ok } = hubCalls(() => service);
const summary = (id: string) => service.store.session(id)?.summary;
/** The environment the session's claude was started with (the fake host writes it). */
const envOf = (id: string) => JSON.parse(readFileSync(join(nodeHome, "hosts", id, "env.json"), "utf8")) as Record<string, string>;
/** What a Bash command in session `id` sees after sourcing its CLAUDE_ENV_FILE. */
const shellEnvOf = (id: string, names: string[]): (string | undefined)[] => {
  const procEnv = envOf(id);
  const envFile = procEnv.CLAUDE_ENV_FILE;
  if (!envFile) return names.map((n) => procEnv[n]);
  const probe = names.map((n) => `if [ "\${${n}+x}" = x ]; then printf '=%s\\0' "\$${n}"; else printf 'u\\0'; fi`).join("; ");
  const out = spawnSync("bash", ["-c", `. "$1"; ${probe}`, "--", envFile], { env: procEnv });
  if (out.status !== 0) throw new Error(`env.sh failed: ${out.stderr.toString("utf8")}`);
  const parts = out.stdout.toString("utf8").split("\0");
  return names.map((_, i) => (parts[i]?.startsWith("=") ? parts[i]!.slice(1) : undefined));
};

const PROJECT_SECRET = "vault-project-Secr3t-7781";
const ORDER_SECRET = "vault-order-Secr3t-4412";
const BOT_ANTHROPIC_KEY = "sk-ant-bot-dummy-key-9912";
const WORKSPACE_ANTHROPIC_KEY = "sk-ant-workspace-key-1104";

beforeAll(async () => {
  gitRepo(repo);
  service = await SessionService.start({ ...sessionConfig(home.dir), boxKey });
  for (const p of ["p1", "p2"]) await ok("project_upsert", { projectId: p, title: p, workspaceRoot: repo });
  await ok("claude_account_secret", { account: { kind: "hub" }, set: { sealed: sealed(WORKSPACE_ANTHROPIC_KEY), endpoint: "https://ws-proxy.devbox.test" } });
});

afterAll(async () => {
  await service.stopAll();
  home.done();
});

test("vault variables reach shell commands via CLAUDE_ENV_FILE without leaking into claude's own auth; secrets masked", async () => {
  // As the vault delivers them: the project's set (including ANTHROPIC_API_KEY and a secret), then an order's.
  const saved = await ok("project_env", {
    projectId: "p1",
    set: [
      { name: "API_URL", value: "https://api.devbox.test" },
      { name: "SHARED", value: "from-project" },
      { name: "STRIPE_KEY", sealed: sealed(PROJECT_SECRET) },
      { name: "ANTHROPIC_API_KEY", sealed: sealed(BOT_ANTHROPIC_KEY) },
    ],
    remove: [],
  });
  expect(saved.secrets.map((s: { name: string }) => s.name)).toEqual(["STRIPE_KEY", "ANTHROPIC_API_KEY"]);
  const ctx = { machineId: "devbox", roots: [repo], home: nodeHome, boxKey };
  for (const [name, value] of [["DEPLOY_TOKEN", ORDER_SECRET], ["SHARED", "from-order"]] as const) {
    const delivered = await deliverSecret({ id: `d-${name}`, sink: "order:devbox:W7", sealed: sealed(value), secretKey: `vault.${name}`, envName: name, projectId: "p1" } as never, ctx);
    expect(delivered.error).toBeUndefined();
  }
  // The node's files are its own: 0600.
  for (const file of [join(nodeHome, "project-env", "p1.json"), join(nodeHome, "order-env", "p1", "W7.json")]) expect(statSync(file).mode & 0o777).toBe(0o600);
  // A bot's secret sits sealed to this node, never as text a broad search prints (security S4); ripgrep, and the
  // search tools built on it, skip project-env, order-env and sessions.
  expect(readFileSync(join(nodeHome, "project-env", "p1.json"), "utf8")).not.toContain(PROJECT_SECRET);

  const launch = (sessionId: string, projectId: string, prompt: string, orderId?: string) =>
    ok("launch", { sessionId, projectId, runtimeMode: "full-access", workspace: { type: "root" }, prompt, runId: `r-${sessionId}`, claudeAccount: { kind: "hub" }, ...(orderId ? { orderId } : {}) });
  await launch("s-project", "p1", `typed ${PROJECT_SECRET} and ${BOT_ANTHROPIC_KEY}`);
  await launch("s-order", "p1", `typed ${ORDER_SECRET} and ${PROJECT_SECRET}`, "W7");
  await launch("s-other", "p2", "hello");
  for (const id of ["s-project", "s-order", "s-other"]) await until(`${id}'s run`, () => summary(id)?.latestRun?.status === "completed");

  const rg = spawnSync("rg", ["-l", "--no-config", "-e", PROJECT_SECRET, "-e", ORDER_SECRET, "-e", BOT_ANTHROPIC_KEY, nodeHome], { encoding: "utf8" });
  if (rg.error === undefined) expect(rg.stdout).toBe("");
  // Restarting a node after sessions/.ignore is written must not fail with ENOTDIR during startup cleanups.
  expect(() => startupCleanups(nodeHome)).not.toThrow();

  // Claude's own process keeps the workspace login/endpoint and never sees the bot's variables.
  const projectProc = envOf("s-project");
  expect([projectProc.ANTHROPIC_API_KEY, projectProc.ANTHROPIC_BASE_URL, projectProc.API_URL, projectProc.STRIPE_KEY]).toEqual([WORKSPACE_ANTHROPIC_KEY, "https://ws-proxy.devbox.test", undefined, undefined]);
  // Shell commands source CLAUDE_ENV_FILE: they see the bot's values (and order wins over bot), and never inherit the
  // workspace's ANTHROPIC_API_KEY or ANTHROPIC_BASE_URL.
  expect(shellEnvOf("s-project", ["API_URL", "SHARED", "STRIPE_KEY", "DEPLOY_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"])).toEqual([
    "https://api.devbox.test", "from-project", PROJECT_SECRET, undefined, BOT_ANTHROPIC_KEY, undefined,
  ]);
  expect(shellEnvOf("s-order", ["API_URL", "SHARED", "STRIPE_KEY", "DEPLOY_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"])).toEqual([
    "https://api.devbox.test", "from-order", PROJECT_SECRET, ORDER_SECRET, BOT_ANTHROPIC_KEY, undefined,
  ]);
  expect(shellEnvOf("s-other", ["API_URL", "SHARED", "STRIPE_KEY", "DEPLOY_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"])).toEqual([
    undefined, undefined, undefined, undefined, undefined, undefined,
  ]);
  // What a session reports is masked by name.
  expect(summary("s-project")?.latestAssistantTail).toBe("ok: typed ***STRIPE_KEY*** and ***ANTHROPIC_API_KEY***");
  expect(summary("s-order")?.latestAssistantTail).toBe("ok: typed ***DEPLOY_TOKEN*** and ***STRIPE_KEY***");
  // The node's session store holds no value it got from the vault (a title is the person's own prompt, as typed).
  const store = JSON.stringify([{ ...summary("s-project"), title: "" }, { ...summary("s-order"), title: "" }, service.store.session("s-order")?.local]);
  for (const value of [PROJECT_SECRET, ORDER_SECRET, BOT_ANTHROPIC_KEY]) expect(store).not.toContain(value);

  // Updating a bot's variables while a session is already running refreshes its env.sh immediately for subsequent
  // shell commands without touching Claude's process environment.
  const ROTATED_KEY = "sk-ant-bot-rotated-key-3344";
  const opens = spyOn(NodeBoxKey.prototype, "open");
  try {
    await ok("project_env", { projectId: "p1", set: [{ name: "ANTHROPIC_API_KEY", sealed: sealed(ROTATED_KEY) }], remove: ["API_URL"] });
    expect(opens.mock.calls.length).toBeLessThanOrEqual(2 + 1 + 2);
  } finally {
    opens.mockRestore();
  }
  expect(shellEnvOf("s-project", ["API_URL", "ANTHROPIC_API_KEY"])).toEqual([undefined, ROTATED_KEY]);
  expect(shellEnvOf("s-order", ["SHARED", "ANTHROPIC_API_KEY"])).toEqual(["from-order", ROTATED_KEY]);
  expect(envOf("s-project").ANTHROPIC_API_KEY).toBe(WORKSPACE_ANTHROPIC_KEY);
});

test("saved variables never appear in CLAUDE_ENV_FILE or a shell's cmdline (local and hosted)", async () => {
  const procEnv = envOf("s-order");
  const envFile = procEnv.CLAUDE_ENV_FILE!;
  const varsFile = sessionVarsPath(envFile);
  expect(statSync(envFile).mode & 0o777).toBe(0o600);
  expect(statSync(varsFile).mode & 0o777).toBe(0o600);

  // Claude Code reads CLAUDE_ENV_FILE and inlines its text into `bash -c` argv. None of the saved values may sit in
  // CLAUDE_ENV_FILE itself, nor in the shell's /proc/<pid>/cmdline / `ps` args when started that way.
  const envText = readFileSync(envFile, "utf8");
  const probe =
    '[ -n "$STRIPE_KEY" ] && [ -n "$DEPLOY_TOKEN" ] && [ -n "$ANTHROPIC_API_KEY" ] && ' +
    '(tr "\\0" " " < /proc/$$/cmdline 2>/dev/null || ps -o args= -p $$)';
  const out = spawnSync("bash", ["-c", `${envText}\n${probe}`], { env: procEnv, encoding: "utf8" });
  expect(out.status).toBe(0);
  const cmdline = out.stdout;
  const ROTATED_KEY = "sk-ant-bot-rotated-key-3344";
  for (const secret of [PROJECT_SECRET, ORDER_SECRET, BOT_ANTHROPIC_KEY, ROTATED_KEY]) {
    expect(envText.includes(secret)).toBe(false);
    expect(cmdline.includes(secret)).toBe(false);
  }

  // Hosted boxes mirror CLAUDE_ENV_FILE and every `. '...'` file it sources, so the 0600 vars file reaches them too.
  const mirrored = named([], { CLAUDE_ENV_FILE: envFile }, [nodeHome], []);
  expect(mirrored).toContain(envFile);
  expect(mirrored).toContain(varsFile);
  expect(mirrored).toContain(join(nodeHome, "order-env", "p1", "W7.sh"));
});

test("a session that only reads or reviews takes its order's read tokens, never its writer's", async () => {
  const WRITE = "ghs_writers0token0Secr3t0001";
  const READ = "ghs_readers0token0Secr3t0002";
  const HOST_WRITE = "gct_writers0host0token0003";
  const HOST_READ = "gct_readers0host0token0004";
  const ctx = { machineId: "devbox", roots: [repo], home: nodeHome, boxKey };
  const hand = (order: string, name: string, value: string) =>
    deliverSecret({ id: `d-${order}-${name}`, sink: `order:devbox:${order}`, sealed: sealed(value), secretKey: `vault.${name}`, envName: name, projectId: "p2" } as never, ctx);
  // As the hub hands them: the writer's under the usual names, the read ones under fleetd's own.
  for (const [name, value] of [["GH_TOKEN", WRITE], ["FLEETD_GIT_TOKEN", HOST_WRITE], ["FLEETD_READ_GH_TOKEN", READ], ["FLEETD_READ_GIT_TOKEN", HOST_READ], ["DEPLOY_TOKEN", ORDER_SECRET]] as const) {
    expect((await hand("W21", name, value)).error).toBeUndefined();
  }
  // A read token's place takes only a token of the host, as the writer's does.
  expect((await hand("W21", "FLEETD_READ_GIT_TOKEN", "not-a-host-token")).error).toBeDefined();
  // An order whose read token hasn't come holds its writer's alone.
  expect((await hand("W22", "GH_TOKEN", WRITE)).error).toBeUndefined();
  expect((await hand("W22", "FLEETD_GIT_TOKEN", HOST_WRITE)).error).toBeUndefined();
  const launch = (sessionId: string, orderId: string, read: boolean) =>
    ok("launch", { sessionId, projectId: "p2", orderId, runtimeMode: "full-access", workspace: { type: "root" }, role: "worker", prompt: `typed ${WRITE} and ${READ}`, runId: `r-${sessionId}`, ...(read ? { repoAccess: "read" } : {}) });
  await launch("s-writer", "W21", false);
  await launch("s-reader", "W21", true);
  await launch("s-early-reader", "W22", true);
  for (const id of ["s-writer", "s-reader", "s-early-reader"]) await until(`${id}'s run`, () => summary(id)?.latestRun?.status === "completed");
  // By what each is, never the value: this machine's own login may stand behind a name the order sets nothing for.
  const kind = (v: string | undefined) => (v === WRITE || v === HOST_WRITE ? "writer's" : v === READ || v === HOST_READ ? "read" : v === ORDER_SECRET ? "order's" : v === undefined ? "none" : "not the order's");
  const seen = (id: string) => shellEnvOf(id, ["GH_TOKEN", "FLEETD_GIT_TOKEN", "FLEETD_READ_GH_TOKEN", "FLEETD_READ_GIT_TOKEN", "DEPLOY_TOKEN"]).map(kind);
  expect(seen("s-writer")).toEqual(["writer's", "writer's", "none", "none", "order's"]);
  expect(seen("s-reader")).toEqual(["read", "read", "none", "none", "order's"]);
  // While the order holds no read token, a reader's script sets none: never the writer's in its place.
  expect(seen("s-early-reader").slice(0, 2).includes("writer's")).toBe(false);
  expect(seen("s-early-reader")[1]).toBe("none");
  const script = (order: string, read: boolean) => readFileSync(join(nodeHome, "order-env", "p2", `${order}${read ? ".read" : ""}.sh`), "utf8");
  for (const order of ["W21", "W22"]) {
    expect(statSync(join(nodeHome, "order-env", "p2", `${order}.read.sh`)).mode & 0o777).toBe(0o600);
    for (const value of [WRITE, HOST_WRITE]) expect(script(order, true).includes(value)).toBe(false);
  }
  expect(script("W22", true)).toBe("");
  expect(script("W21", false).includes(READ) || script("W21", false).includes(HOST_READ)).toBe(false);
  // What a reader's own process, its files and the wrappers' script name hold no writer's token either.
  const proc = envOf("s-reader");
  expect(JSON.stringify(proc).includes(WRITE) || JSON.stringify(proc).includes(HOST_WRITE)).toBe(false);
  expect(proc.FLEETD_ORDER_ENV).toBe(join(nodeHome, "order-env", "p2", "W21.read.sh"));
  expect(envOf("s-writer").FLEETD_ORDER_ENV).toBe(join(nodeHome, "order-env", "p2", "W21.sh"));
  // A box mirrors the reader's script, never the writer's.
  const mirrored = named([], { CLAUDE_ENV_FILE: proc.CLAUDE_ENV_FILE! }, [nodeHome], []);
  expect(mirrored).toContain(join(nodeHome, "order-env", "p2", "W21.read.sh"));
  expect(mirrored).not.toContain(join(nodeHome, "order-env", "p2", "W21.sh"));
  // Either token is masked in what any session of the order reports.
  for (const id of ["s-writer", "s-reader"]) expect(summary(id)?.latestAssistantTail).toBe("ok: typed ***GH_TOKEN*** and ***FLEETD_READ_GH_TOKEN***");
  // A renewed read token reaches the reader at its next command, and the writer's script stays the writer's.
  const RENEWED = "ghs_readers0token0Secr3t0005";
  expect((await hand("W21", "FLEETD_READ_GH_TOKEN", RENEWED)).error).toBeUndefined();
  expect(shellEnvOf("s-reader", ["GH_TOKEN"])[0] === RENEWED).toBe(true);
  expect(seen("s-writer")[0]).toBe("writer's");
  // Taken back, it is gone from the reader, which never falls back to the writer's.
  await ok("order_env_drop", { projectId: "p2", orderId: "W21", name: "FLEETD_READ_GH_TOKEN" });
  expect(seen("s-reader")[0] === "writer's" || seen("s-reader")[0] === "read").toBe(false);
  expect(seen("s-writer")[0]).toBe("writer's");
});

test("a node update replaces only Claude order hosts without live request masking", async () => {
  const pid = (id: string) => service.store.session(id)!.local.pid;
  for (const sessionId of ["old-claude", "current-claude"]) {
    await ok("launch", { sessionId, orderId: "W13", projectId: "p2", runtimeMode: "full-access", workspace: { type: "root" }, role: "worker", prompt: "hello", runId: `first-${sessionId}` });
    await until("the first turn", () => summary(sessionId)?.latestRun?.status === "completed");
  }
  const old = pid("old-claude");
  const current = pid("current-claude");
  await service.shutdown();
  const file = join(nodeHome, "hosts", "old-claude", "host.json");
  const registration = JSON.parse(readFileSync(file, "utf8"));
  delete registration.liveOrderMask;
  writeFileSync(file, JSON.stringify(registration));
  service = await SessionService.start({ ...sessionConfig(home.dir), boxKey });
  expect(pid("current-claude")).toBe(current);
  expect(pid("old-claude")).toBeUndefined();
  await ok("send", { sessionId: "old-claude", runId: "resume", text: "next turn" });
  await until("the resumed turn", () => summary("old-claude")?.latestRun?.id === "resume" && summary("old-claude")?.latestRun?.status === "completed");
  expect(pid("old-claude")).not.toBe(old);
  expect(JSON.parse(readFileSync(file, "utf8")).liveOrderMask).toBe(true);
});

for (const runner of ["Codex", "Claude"]) test(`${runner} picks up an order variable delivered between turns without restarting`, async () => {
  const sessionId = `devbox-${runner}`;
  const orderId = runner === "Codex" ? "W11" : "W12";
  const ensure = spyOn(installation, "ensureCodex").mockResolvedValue("/bin/true");
  const found = spyOn(installation, "foundCodex").mockReturnValue("/bin/true");
  try {
    writeFileSync(join(nodeHome, "openai-key.json"), JSON.stringify({ value: "dummy-workspace-key", endpoint: "http://127.0.0.1:9/v1" }), { mode: 0o600 });
    const model = runner === "Codex" ? { profile: "gpt", model: "gpt-6.3-astra", effort: "high", modelAccount: { provider: "openai", account: { kind: "hub" } } } : {};
    await ok("launch", { sessionId, orderId, projectId: "p2", runtimeMode: "full-access", workspace: { type: "root" }, role: "worker", prompt: "hello", runId: "first", ...model });
    await until("the first turn", () => summary(sessionId)?.latestRun?.status === "completed");
    const pid = service.store.session(sessionId)!.local.pid;
    const env = envOf(sessionId);
    if (runner === "Codex") {
      const spec = JSON.parse(readFileSync(join(nodeHome, "sessions", sessionId, "codex.json"), "utf8"));
      Object.assign(env, spec.config.shell_environment_policy.set);
    }
    const shells = runner === "Codex" ? ["bash", "sh", ...(Bun.which("zsh") ? ["zsh"] : [])] : ["bash"];
    const probe = () => shells.map((shell) => {
      const command = (runner === "Claude" ? '. "$CLAUDE_ENV_FILE"; ' : "") + '[ -n "$DEVBOX_LATE_VAR" ]';
      return spawnSync(shell, ["-c", command], { env, stdio: "ignore" }).status;
    });
    const masker = liveSessionMasker(nodeHome, "p2", orderId, env.CLAUDE_ENV_FILE!);
    expect(masker().empty).toBe(true);
    expect(probe()).toEqual(shells.map(() => 1));
    const ctx = { machineId: "devbox", roots: [repo], home: nodeHome, boxKey, orderDelivered: service.orderDelivered.bind(service) };
    const delivered = await deliverSecret({ id: "late", sink: `order:devbox:${orderId}`, projectId: "p2", secretKey: "devbox.late_var", sealed: sealed("devbox-fixture-only") } as never, ctx);
    expect(delivered.error).toBeUndefined();
    expect(masker().empty).toBe(false);
    await ok("send", { sessionId, runId: "next", text: "check presence" });
    await until("the next turn", () => summary(sessionId)?.latestRun?.id === "next" && summary(sessionId)?.latestRun?.status === "completed");
    expect(service.store.session(sessionId)!.local.pid).toBe(pid);
    expect(probe()).toEqual(shells.map(() => 0));
    await ok("order_env_drop", { projectId: "p2", orderId });
    expect(probe()).toEqual(shells.map(() => 1));
    if (runner === "Codex") {
      rmSync(join(nodeHome, "sessions", sessionId, ".zshenv"));
      await ok("send", { sessionId, runId: "upgrade", text: "resume with live variables" });
      await until("the upgraded turn", () => summary(sessionId)?.latestRun?.id === "upgrade" && summary(sessionId)?.latestRun?.status === "completed");
      expect(service.store.session(sessionId)!.local.pid).not.toBe(pid);
    }
  } finally {
    ensure.mockRestore();
    found.mockRestore();
  }
});

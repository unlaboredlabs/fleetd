// Leads and agents on an endpoint a person added, through the node's session service: fleetd's own session host
// (src/main.ts session-host) drives OpenCode over ACP, its relay calls a stand-in endpoint. OpenCode is a stand-in too
// (./fake-opencode.ts), so this runs everywhere; with OPENCODE_TEST_BIN=/absolute/path/to/the/pinned/opencode the same
// tests run on the real one. Made-up keys only.
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { completedRuns, leadMessages } from "../../src/hub/chat/history.ts";
import { applyConnectionKey } from "../../src/node/actions/connections.ts";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import { marker, readRegistration } from "../../src/node/runner/host.ts";
import * as opencode from "../../src/node/runner/opencode.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import { ACP_ENV, startSession } from "../../src/node/runner/host/session.ts";
import * as opencodeSpec from "../../src/node/runner/opencode_spec.ts";
import { descendants, table } from "../../src/node/runner/procs.ts";
import { stagedPath } from "../../src/node/sessions/copy.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import type { SessionConnection } from "../../src/shared/connections.ts";
import { runActive } from "../../src/shared/sessions.ts";
import { tempHome } from "../helpers.ts";
import { type Asked, type EndpointKind, fakeEndpoint, type Reply } from "./fake-endpoint.ts";
import { gitRepo, hubCalls, sealer, sessionConfig, syncedFirst, until } from "./session-kit.ts";

setDefaultTimeout(60_000);
const KEY = "sk-marked-key-3f9a1c77";
const TOKEN = "made-up-token-Hq4Zt8Lw1Vr6";
const ID = "abcdefgh";
const MODEL = `@${ID}/maker/model-1`;
const home = tempHome();

async function machine(name: string) {
  const dir = join(home.dir, name);
  const repo = join(dir, "repo");
  gitRepo(repo);
  mkdirSync(join(dir, "user"), { recursive: true });
  const boxKey = loadOrCreateBoxKey(join(dir, "node"));
  const start = async () => {
    const service = await SessionService.start(
      sessionConfig(dir, {
        baseEnv: { HOME: join(dir, "user"), PATH: process.env.PATH ?? "/usr/bin:/bin", OPENAI_API_KEY: "sk-of-the-machine-1234567" },
        fleetd: [process.execPath, join(import.meta.dir, "../../src/main.ts")],
        boxKey,
      }),
    );
    service.attach(() => {});
    return service;
  };
  let service = await start();
  const { call, ok } = hubCalls(() => service);
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
  await ok("project_env", { projectId: "p1", set: [{ name: "DEPLOY_TOKEN", sealed: sealer(boxKey)(TOKEN) }], remove: [] });
  const summary = (id: string) => service.store.session(id)!.summary;
  return {
    dir,
    repo,
    service,
    /** The node goes and comes again, as for an update, with `between` done while it is away. */
    restart: async (between: () => void) => {
      await service.shutdown();
      between();
      return (service = await start());
    },
    call,
    ok,
    summary,
    key: (address: string, value = KEY) => applyConnectionKey(join(dir, "node"), ID, { sealed: sealer(boxKey)(value), endpoint: address }, boxKey),
    connection: (kind: EndpointKind, address: string, model: Partial<SessionConnection["model"]> = {}): SessionConnection => ({
      id: ID, name: "Stand-in", address, kind, keyHeader: "bearer", hasKey: true,
      model: { id: "maker/model-1", name: "Model One", context: 131_072, images: true, levels: ["low", "high"], price: { input: 2, output: 10, cacheRead: 0.5 }, ...model },
    }),
    launch: (sessionId: string, connection: SessionConnection, prompt: string, more: Record<string, unknown> = {}) =>
      call("launch", { sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt, runId: `${sessionId}-1`, role: "lead", model: MODEL, effort: "high", connection, ...more }),
    send: (sessionId: string, n: number, text: string, more: Record<string, unknown> = {}) => ok("send", { sessionId, text, runId: `${sessionId}-${n}`, ...more }),
    ended: (sessionId: string, n: number) =>
      until(`${sessionId}-${n} ends`, () => {
        const run = service.store.runs(sessionId).find((r) => r.id === `${sessionId}-${n}`);
        return run && !runActive(run.status) ? run : undefined;
      }, 40_000),
  };
}

let program: string;
let devbox: Awaited<ReturnType<typeof machine>>;
let laptop: typeof devbox;
const endpoints: ReturnType<typeof fakeEndpoint>[] = [];
const endpoint = (kind: EndpointKind, reply: (a: Asked, n: number) => Reply | Promise<Reply>) => {
  const end = fakeEndpoint(kind, reply);
  endpoints.push(end);
  return end;
};

beforeAll(async () => {
  let bin = process.env.OPENCODE_TEST_BIN;
  if (!bin) {
    bin = join(home.dir, "opencode");
    writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "fake-opencode.ts")}' "$@"\n`);
    chmodSync(bin, 0o755);
  }
  program = bin;
  spyOn(opencode, "ensure").mockResolvedValue(bin);
  spyOn(opencode, "found").mockReturnValue(bin);
  spyOn(opencode, "managed").mockReturnValue(undefined);
  [devbox, laptop] = await Promise.all([machine("devbox"), machine("laptop")]);
});
afterEach(() => {
  for (const end of endpoints.splice(0)) end.stop();
});
afterAll(async () => {
  await Promise.all([devbox.service.stopAll(), laptop.service.stopAll()]);
  open(home.dir);
  home.done();
});

/** Its settings folders are read-only. */
const open = (dir: string): void => {
  chmodSync(dir, 0o700);
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) open(join(dir, e.name));
};
const filesWith = (dir: string, text: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)).filter((f) => {
    try {
      return readFileSync(f).includes(text);
    } catch (e) {
      // OpenCode removes its database's own files as it ends, maybe since they were listed here.
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw e;
    }
  });

for (const kind of ["chat", "responses", "messages"] as const)
  test(`${kind}: a lead starts, works, is steered and stopped; its tokens at the endpoint's price, its key nowhere`, async () => {
    const id = `lead-${kind}`;
    const end = endpoint(kind, (a) =>
      a.text.includes("STOP-ME") ? "hang" : a.text.includes("STEER-1") ? { text: "Turned." } : a.text.includes("Wait.") ? { tool: "shell", input: { command: "sleep 1; echo slept", description: "Wait" } } : a.results ? { text: `Done with ${KEY}.` } : { tool: "shell", input: { command: "echo hello", description: "Say" } },
    );
    await devbox.key(end.url);
    expect((await devbox.launch(id, devbox.connection(kind, end.url), "Begin.")).result).toMatchObject({ ok: { kind: "launched" } });
    const first = await devbox.ended(id, 1);
    expect(first).toMatchObject({ status: "completed", usage: { inputTokens: 1600, outputTokens: 40, cacheReadInputTokens: 400 } });
    expect(first.usage!.costUsd).toBeCloseTo((1600 * 2 + 40 * 10 + 400 * 0.5) / 1e6, 10);
    // The model that ran, by the name the lead was given: no other model took over.
    expect(devbox.summary(id)).toMatchObject({ model: MODEL, leadModel: MODEL });
    expect(devbox.summary(id).usageAccount).toBeUndefined();

    await devbox.send(id, 2, "Wait.", { leadGroup: "ada", mode: "boundary" });
    await until("the command runs", () => end.asked.length === 3);
    await Bun.sleep(300);
    await devbox.send(id, 3, "STEER-1", { leadGroup: "ada", mode: "boundary" });
    expect(await devbox.ended(id, 3)).toMatchObject({ status: "completed" });
    expect(await devbox.ended(id, 2)).toMatchObject({ end: "superseded", supersededBy: `${id}-3` });

    // The very next request after the tool sees the new message exactly once.
    expect(end.asked).toHaveLength(4);
    expect(end.asked[3]!.text.match(/STEER-1/g)).toHaveLength(1);

    await devbox.send(id, 4, "STOP-ME");
    await until("the endpoint is asked", () => end.asked.at(-1)!.text.includes("STOP-ME"));
    await devbox.ok("interrupt", { sessionId: id });
    expect(await devbox.ended(id, 4)).toMatchObject({ status: "interrupted" });

    expect(end.asked.every((a) => a.headers.authorization === `Bearer ${KEY}` && !a.text.includes("sk-of-the-machine"))).toBe(true);
    await devbox.ok("stop", { sessionId: id });
    expect(filesWith(join(devbox.dir, "node"), KEY)).toEqual([join(devbox.dir, "node/connections", `${ID}.json`)]);
  });

test("a steer during the lead's final answer keeps both unmarked replies in chat", async () => {
  const id = "lead-finishing";
  const first = Promise.withResolvers<Reply>();
  const end = endpoint("chat", (_, n) => n === 1 ? first.promise : { text: "Second answer." });
  await devbox.key(end.url);
  const group = { leadGroup: "ada" };
  await devbox.launch(id, devbox.connection("chat", end.url), "[m1] First question", group);
  await until("first question reached the model", () => end.asked.length === 1);
  await devbox.send(id, 2, "[m2] Second question", { ...group, mode: "boundary" });
  first.resolve({ text: "First answer." });
  await devbox.ended(id, 2);
  expect(end.asked).toHaveLength(2);
  expect(end.asked[1]!.text).toContain("First answer.");
  const store = devbox.service.store;
  const [messages] = store.newestMessages(id, 10);
  expect(leadMessages(id, messages, completedRuns(store.runs(id))).map(m => m.text)).toEqual(["First answer.", "Second answer."]);
  await devbox.ok("stop", { sessionId: id });
});

test("killed with its host in the middle of a tool call, an agent goes on in the same conversation with the next message", async () => {
  const end = endpoint("chat", (a) => (a.text.includes("Go on.") ? { text: "Went on." } : { tool: "shell", input: { command: "echo begun > begun; sleep 60", description: "Wait" } }));
  await devbox.key(end.url);
  expect((await devbox.launch("killed", devbox.connection("chat", end.url), "Begin.", { role: "worker" })).result).toMatchObject({ ok: {} });
  await until("the command runs", () => existsSync(join(devbox.repo, "begun")));
  const host = readRegistration(join(devbox.dir, "node/hosts/killed"))!;
  for (const p of [host.hostPid, ...descendants(table(), host.hostPid).map((p) => p.pid)]) process.kill(p, "SIGKILL");
  expect(await devbox.ended("killed", 1)).toMatchObject({ status: "failed", failure: { class: "process_exited" } });
  await devbox.send("killed", 2, "Go on.");
  expect(await devbox.ended("killed", 2)).toMatchObject({ status: "completed" });
  const last = end.asked.at(-1)!;
  for (const kept of ["Begin.", "echo begun > begun", "Go on."]) expect(last.text).toContain(kept);
});

test("a node's update ends the hosts whose relay took a finished answer for a dropped one, and their work goes on in the same conversation", async () => {
  const updated = await machine("updated");
  const end = endpoint("chat", (a) => ({ text: a.text.includes("Go on.") ? "Went on." : "Noted." }));
  await updated.key(end.url);
  const registration = (id: string) => join(updated.dir, "node/hosts", id, "host.json");
  for (const id of ["before", "since"]) {
    await updated.launch(id, updated.connection("chat", end.url), "The code is heron.");
    expect(await updated.ended(id, 1)).toMatchObject({ status: "completed" });
  }
  const hosts = ["before", "since"].map((id) => readRegistration(dirname(registration(id)))!.hostPid);
  const service = await updated.restart(() => {
    const { doneAtLastEvent, ...older } = JSON.parse(readFileSync(registration("before"), "utf8"));
    expect(doneAtLastEvent).toBe(true);
    writeFileSync(registration("before"), JSON.stringify(older));
  });
  try {
    for (const id of ["before", "since"]) {
      await updated.send(id, 2, "Go on.");
      expect(await updated.ended(id, 2)).toMatchObject({ status: "completed" });
      expect(end.asked.at(-1)!.text).toContain("The code is heron.");
    }
    const now = ["before", "since"].map((id) => readRegistration(dirname(registration(id)))!.hostPid);
    expect(now[0]).not.toBe(hosts[0]);
    expect(now[1]).toBe(hosts[1]);
  } finally {
    await service.stopAll();
  }
});

test("a conversation OpenCode no longer has goes on in a new one with what was said, and the chat says so", async () => {
  const end = endpoint("chat", (a) => ({ text: a.text.includes("Which code?") ? "Heron." : "Noted." }));
  await devbox.key(end.url);
  await devbox.launch("lost", devbox.connection("chat", end.url), "The code is heron.");
  expect(await devbox.ended("lost", 1)).toMatchObject({ status: "completed" });
  const host = readRegistration(join(devbox.dir, "node/hosts/lost"))!;
  for (const p of [host.hostPid, ...descendants(table(), host.hostPid).map((p) => p.pid)]) process.kill(p, "SIGKILL");
  await until("its host is gone", () => !table().some((p) => p.pid === host.hostPid));
  rmSync(dirname(join(devbox.dir, "node/sessions/lost/opencode", opencodeSpec.DATABASE)), { recursive: true, force: true });
  await devbox.send("lost", 2, "Which code?");
  expect(await devbox.ended("lost", 2)).toMatchObject({ status: "completed" });
  for (const kept of ["The code is heron.", "Noted.", "Which code?"]) expect(end.asked.at(-1)!.text).toContain(kept);
  const said = devbox.service.store.newestMessages("lost", 10)[0].map((m) => m.text).join("\n");
  expect(said).toContain("OpenCode couldn't open this session's earlier conversation, so it goes on in a new one, with the messages so far as context.");
  await devbox.ok("stop", { sessionId: "lost" });
});

test("a lead's conversation goes on on another computer, in its folder there, without the bot's values", async () => {
  const end = endpoint("chat", (a) => (a.text.includes("Which code?") ? { text: "Heron." } : a.results ? { text: "Noted." } : { tool: "shell", input: { command: "echo $DEPLOY_TOKEN; pwd", description: "Say" } }));
  for (const m of [devbox, laptop]) await m.key(end.url);
  await devbox.launch("moving", devbox.connection("chat", end.url), "The code is heron.");
  expect(await devbox.ended("moving", 1)).toMatchObject({ status: "completed" });

  const pieces: Buffer[] = [];
  for (let held: { offset?: number; sha256?: string } = {}; ; ) {
    const piece = await devbox.ok("session_copy", { sessionId: "moving", ...held });
    if (piece.offset === 0) pieces.length = 0;
    pieces.push(Buffer.from(piece.dataB64, "base64"));
    const offset = Buffer.concat(pieces).length;
    held = { offset, sha256: createHash("sha256").update(Buffer.concat(pieces)).digest("hex") };
    if (!piece.more) break;
  }
  const copy = Buffer.concat(pieces);
  expect(copy.subarray(0, 15).toString()).toBe("SQLite format 3");
  expect(copy.includes(TOKEN)).toBe(false);
  expect(existsSync(join(devbox.dir, "node/sessions/moving/opencode-copy.db"))).toBe(false);

  await laptop.ok("session_restore", { sessionId: "moved", offset: 0, dataB64: copy.toString("base64") });
  const state = join(laptop.dir, "node/sessions/moved/opencode-session");
  const staged = stagedPath(join(laptop.dir, "node"), "moved");
  let still = false;
  const synced = syncedFirst((target) => (target === state && (still = existsSync(staged))));
  expect((await laptop.launch("moved", laptop.connection("chat", end.url), "Which code?", { restore: true })).result).toMatchObject({ ok: { kind: "launched" } });
  // The staged copy goes only once the disk holds which conversation it became.
  expect(synced.done()).toContain(state);
  expect([still, existsSync(staged)]).toEqual([true, false]);
  expect(await laptop.ended("moved", 1)).toMatchObject({ status: "completed" });
  const asked = end.asked.at(-1)!;
  for (const kept of ["The code is heron.", "Noted.", "Which code?", "***DEPLOY_TOKEN***"]) expect(asked.text).toContain(kept);
  const db = new Database(join(laptop.dir, "node/sessions/moved/opencode", opencodeSpec.DATABASE), { readonly: true });
  expect(db.query("SELECT directory FROM session_v2").all()).toEqual([{ directory: laptop.repo }]);
  db.close();
});

test("a limit, a wrong key, a model that's gone and a dead address each end the turn in their own words, and hold no account", async () => {
  const said: Record<string, Reply> = {
    limit: { status: 429, body: { error: { message: "Slow down" } }, headers: { "retry-after": "7200" } },
    wrapped: { status: 200, body: { error: { code: 429, message: "Too many requests, reset after 2h" } } },
    credit: { status: 402, body: { error: { message: "Add credits" } } },
    key: { status: 401, body: { error: { message: `no such key: ${KEY}` } } },
    model: { status: 404, body: { error: { message: "No endpoints found for maker/model-1." } } },
  };
  const end = endpoint("chat", (a) => said[Object.keys(said).filter((k) => a.text.includes(`try ${k}`)).at(-1)!] ?? { text: "Fine." });
  await devbox.key(end.url);
  const connection = devbox.connection("chat", end.url);
  await Promise.all(
    Object.entries({
      limit: { class: "usage_limit", apiStatus: 429, resetAt: expect.any(String) },
      wrapped: { class: "usage_limit", apiStatus: 429, resetAt: expect.any(String) },
      credit: { class: "usage_limit", apiStatus: 402 },
      key: { class: "auth", apiStatus: 401 },
      model: { class: "invalid_request", apiStatus: 404, message: expect.stringContaining("No endpoints found") },
    }).map(async ([what, failure]) => {
      await devbox.launch(what, connection, `try ${what}`, { role: "worker" });
      const run = await devbox.ended(what, 1);
      expect(run).toMatchObject({ status: "failed", failure });
      expect(run.failure!.model).toBeUndefined();
      expect(JSON.stringify(run)).not.toContain(KEY);
    }),
  );
  const gone = fakeEndpoint("chat", () => ({ text: "hi" }));
  gone.stop();
  await devbox.key(gone.url);
  await devbox.launch("dead", devbox.connection("chat", gone.url), "try", { role: "worker" });
  expect(await devbox.ended("dead", 1)).toMatchObject({ status: "failed", failure: { class: "network", message: expect.stringContaining(`Can't reach ${new URL(gone.url).host}`) } });
  // A cloud team's linked machine: the launch's own word keeps the calls off this machine's network.
  await devbox.key(end.url);
  await devbox.launch("private", { ...devbox.connection("chat", end.url), reach: "public" }, "try private", { role: "worker" });
  const refused = await devbox.ended("private", 1);
  expect(refused).toMatchObject({ status: "failed", failure: { class: "network", message: expect.stringContaining("leads to a private address") } });
  expect(JSON.stringify(refused)).not.toContain(KEY);
  expect(JSON.stringify(end.asked)).not.toContain("try private");
  expect(devbox.service.loginLimits()).toEqual([]);
  expect(filesWith(join(devbox.dir, "node"), KEY)).toEqual([join(devbox.dir, "node/connections", `${ID}.json`)]);
});

test("nothing starts where the computer's own OpenCode settings would reach it, or without its endpoint", async () => {
  const connection = devbox.connection("chat", "https://models.example/v1");
  spyOn(opencode, "managed").mockReturnValueOnce("This computer has OpenCode settings for everyone on it, in /etc/opencode.");
  expect((await devbox.launch("managed", connection, "Begin.")).result).toMatchObject({ err: { code: "runner_unavailable", message: expect.stringContaining("/etc/opencode") } });
  expect((await devbox.launch("bare", connection, "Begin.", { connection: undefined, profile: "x" })).result).toMatchObject({ err: { code: "runner_unavailable", message: expect.stringContaining("without its model's endpoint") } });
});

test("on fleetd's computers, where only the variables' file has them, the bot's values never leave for the endpoint", async () => {
  const dir = join(home.dir, "hosted");
  mkdirSync(join(dir, "repo"), { recursive: true });
  const [variables, envFile] = [join(dir, "env-vars.sh"), join(dir, "env.sh")];
  writeFileSync(variables, `export DEPLOY_TOKEN='${TOKEN}' # fleetd:secret\n`);
  writeFileSync(envFile, `. '${variables}'\n`);
  const end = endpoint("chat", (a) => (a.results ? { text: "Done." } : { tool: "shell", input: { command: 'echo "it is $DEPLOY_TOKEN"', description: "Say" } }));
  const [cwd, own, file] = [join(dir, "repo"), join(dir, "opencode"), join(dir, "acp.json")];
  const env = { PATH: process.env.PATH!, HOME: dir, TMPDIR: dir };
  writeFileSync(file, JSON.stringify(opencodeSpec.spec({
    home: own, cwd, addDirs: [], mcpConfig: JSON.stringify({ mcpServers: {} }), effort: "high", approval: false, deny: [], allow: [], ask: [], role: "worker",
    stateFile: join(dir, "session"), env, envFile, auth: { kind: "key", key: "session-token-0123" }, connection: devbox.connection("chat", end.url),
  })));
  const events: RunnerEvent[] = [];
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, opencodeSpec.spawnEnv(env, own), { [ACP_ENV]: file, FLEETD_MASK_PROJECT: "p1" });
  const session = await startSession(program, opencodeSpec.args(), "hosted", marker("oc-hosted"), (e) => events.push(e)).finally(() => {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
  });
  const seen = (key: string) => events.some((e) => typeof e === "object" && key in e);
  session.command({ Send: { run_id: "r1", text: "Begin.", mode: "plain" } });
  await until("the turn ends", () => seen("RunEnded"));
  session.command({ Shutdown: { grace: { secs: 0, nanos: 0 } } });
  await until("OpenCode exits", () => seen("Exited"));
  // The command had the value and its output went to the endpoint masked.
  expect(end.asked.at(-1)!.text).toContain("it is ***DEPLOY_TOKEN***");
  expect(end.asked.map((a) => a.text).join()).not.toContain(TOKEN);
});

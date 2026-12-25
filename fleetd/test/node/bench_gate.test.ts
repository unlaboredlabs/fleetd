import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { join } from "node:path";
import * as installation from "../../src/node/runner/codex_install.ts";
import { processPlace } from "../../src/node/place/process.ts";
import { exchange, OFFLINE, PRIVATE_GIT, type BenchConfig } from "../../src/node/sessions/bench.ts";
import { type SessionConfig, SessionService } from "../../src/node/sessions/index.ts";
import { git } from "../../src/node/worktree/index.ts";
import { refusal, tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./session-kit.ts";

setDefaultTimeout(30_000);
type Event = Parameters<BenchConfig["exchange"]>[0];
const approved = (event: Event) => ({ ok: true, head: event.request!.head, treeDigest: "a".repeat(64), gitlinksUnchanged: true });
const task = { taskId: "child", attempt: 1, parentTaskId: "parent" };
const workspace = { type: "worktree", baseRef: "main", branch: "writer" };
const launch = { projectId: "demo", sessionId: "writer", runId: "first", task, role: "worker", runtimeMode: "full-access", prompt: "hello", workspace };
const setup = { commands: ["touch setup-ran"] };
let clean: () => Promise<void>;
afterEach(async () => { await clean(); });

async function fixture(offline = false, more: Partial<SessionConfig> = {}) {
  const home = tempHome();
  const root = join(home.dir, "repo");
  gitRepo(root);
  const events: Event[] = [];
  const qa: { verify: BenchConfig["exchange"] } = { verify: async event => approved(event) };
  const bench: BenchConfig = {
    ...(offline ? { profile: OFFLINE, offlineSocket: join(root, "host.sock") } : {}),
    projects: new Map([["demo", { trialId: "trial", repoId: "repo" }]]),
    exchange: async event => {
      events.push(event);
      return event.request ? qa.verify(event) : { ok: true };
    },
  };
  const service = await SessionService.start(sessionConfig(home.dir, { bench, ...more }));
  clean = async () => { await service.stopAll(); home.done(); };
  const { ok, call } = hubCalls(() => service);
  await ok("project_upsert", { projectId: "demo", workspaceRoot: root, title: "demo" });
  const done = (session = "writer") => until("run complete", () => service.store.session(session)?.summary.latestRun?.status === "completed");
  const reasons = () => events.flatMap(event => event.request ? [event.request.reason] : []);
  return { service, bench, qa, root, events, reasons, ok, call, done, path: join(home.dir, "node/worktrees/demo/writer") };
}

const protectedLaunch = { ...launch, model: "openai/gpt-6.3-astra", effort: "medium", exactModel: true };

/** Codex's note that it took a turn's input in, which it sends before it asks the model. */
const taken = ({ clientUserMessageId }: any) => ({ type: "userMessage", id: "input", clientId: clientUserMessageId });

/** `errors` are Codex's for the first turns; the turns after them complete. */
async function protectedFixture(accept: boolean, errors: unknown[] = [], more: Partial<SessionConfig> = {}, spent = false) {
  const setup = await fixture(true, more);
  const path = setup.bench.offlineSocket!;
  const hosts: any[] = [];
  const requests: any[] = [];
  const plans: any[] = [];
  const threads: any[] = [];
  const server = createServer(client => {
    let dispatchId: string;
    const send = (packet: unknown) => client.write(`${JSON.stringify({ dispatchId, ...packet as object })}\n`);
    createInterface({ input: client }).on("line", line => {
      const frame = JSON.parse(line);
      if (frame.event === "launch") {
        hosts.push(frame);
        dispatchId = frame.dispatchId;
        send({ pid: 999_999_999 });
        return;
      }
      if (frame.plannedInput) return plans.push(frame.plannedInput);
      const { id, method, params } = frame.rpc;
      if (method === "initialize") send({ rpc: { id, result: {} } });
      if (method === "thread/start" || method === "thread/resume") {
        threads.push([method, params.threadId]);
        expect(params.config).toEqual(hosts.at(-1).config);
        send({ rpc: { id, result: { ...params, thread: { id: "thread" } } } });
      }
      if (method !== "turn/start") return;
      expect(plans[requests.length]).toEqual(params.input);
      requests.push(params);
      const error = errors[requests.length - 1];
      const turn = { id: `turn-${requests.length}`, ...(error ? { status: "failed", error } : { status: "completed" }), items: [{ type: "agentMessage", id: "msg", text: "settled", phase: "final_answer" }] };
      send({ rpc: { id, result: { turn } }, ...(accept ? { turnId: turn.id } : {}) });
      send({ rpc: { method: "item/completed", params: { threadId: "thread", turnId: turn.id, item: taken(params) } } });
      send({ rpc: { method: "turn/completed", params: { threadId: "thread", turn } }, ...(error && spent ? { spent } : {}) });
      client.end();
    });
  });
  await new Promise<void>(resolve => server.listen(path, resolve));
  const teardown = clean;
  clean = async () => { server.close(); await teardown(); };
  return { ...setup, hosts, requests, threads };
}

test("offline Bench isolates reviews and starts a fresh protected host per wake and repair with settled context", async () => {
  const { ok, done, hosts, requests, events, service, root } = await protectedFixture(true);
  const projectId = "demo";
  const path = ".fleetd/policy.yaml";
  expect(await ok("read_file", { projectId, path })).toEqual({ kind: "file" });
  mkdirSync(join(root, ".fleetd"), { recursive: true });
  writeFileSync(join(root, path), "version: 1\n");
  expect(await ok("read_file", { projectId, path })).toEqual({ kind: "file", contents: "version: 1\n" });
  expect(await refusal(ok("read_file", { projectId, path: ".git/config" }))).toThrow("offline Bench");
  expect(await refusal(ok("default_branch", { projectId: "other" }))).toThrow("offline Bench");
  expect(await ok("default_branch", { projectId })).toEqual({ kind: "default_branch", branch: "main" });
  await ok("launch", protectedLaunch);
  await done();
  await ok("send", { sessionId: "writer", runId: "wake", text: "continue" });
  await done();
  const head = (await git(root, ["rev-parse", "HEAD"])).trim();
  await ok("launch", { ...protectedLaunch, sessionId: "review", runId: "check", task: { ...task, taskId: "reader" },
    exactReview: true, workspace: { type: "detached", baseRef: "main", pr: 1, head }, prompt: "review" });
  await done("review");
  await ok("send", { sessionId: "writer", runId: "repair", taskAttempt: 2, text: "repair the finding" });
  await done();
  expect(new Set(hosts.map(host => host.dispatchId)).size).toBe(4);
  expect(hosts[2]).toMatchObject({ taskId: "reader", sessionId: "review", writer: false, review: true });
  expect(hosts[3]).toMatchObject({ generation: hosts[0].generation, attempt: 2, taskId: "child", runId: "repair" });
  expect(hosts[0].config.mcp_servers.fleetd.env).toEqual({ FLEETD_NODE_SOCK: "/run/broker.sock", FLEETD_THREAD_ID: "writer" });
  expect(requests.map(request => request.clientUserMessageId)).toEqual(["first", "wake", "check", "repair"]);
  expect(requests[1].input[0].text).toContain("hello");
  expect(requests[1].input[0].text).toContain("settled");
  expect(requests[2].input[0].text).not.toContain("settled");
  expect(requests[3].input[0].text).toContain("continue");
  expect(requests[3].input[1].text).toBe("repair the finding");
  expect(events.filter(event => event.event === "ready")).toHaveLength(4);
  await service.shutdown();
  expect(events.filter(event => event.event === "retained")).toMatchObject([
    { runId: "repair", sessionId: "writer", dispatchId: hosts[3].dispatchId }, { runId: "check", sessionId: "review", dispatchId: hosts[2].dispatchId },
  ]);
});

/** What Codex 0.179.0 says of a turn that failed, by what the model API did. */
const failed = {
  "429": { message: "exceeded retry limit, last status: 429 Too Many Requests. Try again at 2026-12-22 17:18:37 UTC.",
    codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } },
  "503": { message: "unexpected status 503 Service Unavailable: The server is overloaded, url: http://127.0.0.1:1/v1/responses",
    codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } },
  "broken stream": { message: "stream disconnected before completion: stream closed before response.completed", codexErrorInfo: "other" },
  "400": { message: JSON.stringify({ error: { message: "Invalid value: input", type: "invalid_request_error", code: "invalid_value" } }), codexErrorInfo: "other" },
};
type Way = keyof typeof failed;
const latest = (service: SessionService) => service.store.session("writer")?.summary.latestRun;
const retryItem = (service: SessionService, n: number) => service.store.item("writer", `node-retry-first-${n}`)?.kind as
  { delayMs: number; reason: { class: string } } | undefined;

/** An ordinary Codex session, its app-server a stand-in that fails its first turns with `errors`. */
async function ordinary(errors: unknown[], more: Partial<SessionConfig> = {}) {
  const home = tempHome();
  const binary = join(home.dir, "codex");
  const log = join(home.dir, "turns");
  writeFileSync(binary, `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
const send = message => console.log(JSON.stringify(message));
let text = "";
process.stdin.on("data", chunk => {
  text += chunk;
  for (let end; (end = text.indexOf("\\n")) >= 0; text = text.slice(end + 1)) {
    const { id, method, params } = JSON.parse(text.slice(0, end));
    if (method === "initialize") send({ id, result: {} });
    if (method === "thread/start" || method === "thread/resume") send({ id, result: { ...params, thread: { id: "thread" } } });
    if (method !== "turn/start") continue;
    appendFileSync(${JSON.stringify(log)}, JSON.stringify(params.input) + "\\n");
    const n = readFileSync(${JSON.stringify(log)}, "utf8").trim().split("\\n").length;
    const error = ${JSON.stringify(errors)}[n - 1];
    const turn = { id: "turn-" + n, items: [{ type: "agentMessage", id: "msg", text: "settled", phase: "final_answer" }], ...(error ? { status: "failed", error } : { status: "completed" }) };
    send({ id, result: { turn } });
    send({ method: "item/completed", params: { threadId: "thread", turnId: turn.id, item: { type: "userMessage", id: "input", clientId: params.clientUserMessageId } } });
    send({ method: "turn/completed", params: { threadId: "thread", turn } });
  }
});
`, { mode: 0o700 });
  const spies = [spyOn(installation, "ensureCodex").mockResolvedValue(binary), spyOn(installation, "foundCodex").mockReturnValue(binary)];
  const root = join(home.dir, "repo");
  gitRepo(root);
  mkdirSync(join(home.dir, "node"), { recursive: true });
  writeFileSync(join(home.dir, "node/openai-key.json"), JSON.stringify({ value: "dummy-workspace-key", endpoint: "http://127.0.0.1:1/v1" }), { mode: 0o600 });
  const service = await SessionService.start(sessionConfig(home.dir, {
    baseEnv: { HOME: home.dir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
    fleetd: [process.execPath, join(import.meta.dir, "../../src/main.ts")], ...more,
  }));
  clean = async () => { await service.stopAll(); for (const spy of spies) spy.mockRestore(); home.done(); };
  service.attach(() => {});
  const { ok } = hubCalls(() => service);
  await ok("project_upsert", { projectId: "demo", workspaceRoot: root, title: "demo" });
  const texts = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line).at(-1).text as string) : [];
  return { service, ok, texts, launch: { ...protectedLaunch, model: "gpt-6.3-astra", workspace: { type: "root" }, task: undefined,
    modelAccount: { provider: "openai", account: { kind: "hub" } } } };
}

async function session(kind: string, errors: unknown[], more?: Partial<SessionConfig>) {
  if (kind === "an ordinary") return ordinary(errors, more);
  const { service, ok, requests } = await protectedFixture(true, errors, more);
  return { service, ok, launch: protectedLaunch, texts: () => requests.map(request => request.input.at(-1).text as string) };
}

for (const kind of ["a private", "an ordinary"]) {
  test.each(["503", "broken stream"] as const)(`${kind} turn that fails of a %s goes on after the node's own waits, in its words`, async way => {
    const { service, ok, texts, launch } = await session(kind, [failed[way], failed[way]]);
    await ok("launch", launch);
    await until("run complete", () => latest(service)?.status === "completed");
    expect(texts()).toEqual(["hello", "Continue where you left off.", "Continue where you left off."]);
    expect(latest(service)?.id).toBe("first");
    const reason = { class: way === "503" ? "overloaded" : "network" };
    expect([1, 2].map(n => retryItem(service, n))).toMatchObject([{ delayMs: 50, reason }, { delayMs: 50, reason }]);
  });

  test(`${kind} turn that fails of a 503 first waits about 15 s`, async () => {
    const { service, ok, launch } = await session(kind, [failed["503"]], { retryScheduleMs: undefined });
    await ok("launch", launch);
    const { delayMs } = await until("the node's retry", () => retryItem(service, 1));
    expect(delayMs).toBeGreaterThanOrEqual(13_000);
    expect(delayMs).toBeLessThanOrEqual(17_000);
  });

  test.each([["429", "rate_limit"], ["400", "other"]] as [Way, string][])(`${kind} turn that fails of a %s ends its run at once, with no reset named`, async (way, cls) => {
    const { service, ok, texts, launch } = await session(kind, [failed[way]]);
    await ok("launch", launch);
    await until("run failed", () => latest(service)?.status === "failed");
    expect(latest(service)?.failure).toMatchObject({ class: cls });
    expect(latest(service)?.failure?.resetAt).toBeUndefined();
    expect(retryItem(service, 1)).toBeUndefined();
    expect(texts()).toEqual(["hello"]);
  });
}

test("a carried-on private turn keeps its run, checkout and Codex thread, and its next wake starts afresh", async () => {
  const { ok, done, events, hosts, requests, threads, reasons, path } = await protectedFixture(true, [failed["503"]]);
  await ok("launch", protectedLaunch);
  writeFileSync(join(path, "left.txt"), "by the failed turn");
  await done();
  const [first, second] = hosts;
  expect(second).toMatchObject({ runId: "first", sessionId: "writer", generation: first.generation, attempt: 1 });
  expect(second.dispatchId).not.toBe(first.dispatchId);
  expect([first.alias, second.alias]).toEqual([null, expect.stringMatching(/^[0-9a-f-]{36}$/)]);
  expect(threads).toEqual([["thread/start", undefined], ["thread/resume", "thread"]]);
  expect(requests[1].input).toEqual([{ type: "text", text: "Continue where you left off.", text_elements: [] }]);
  expect(reasons()).toEqual(["fresh", "handoff", "reuse", "handoff"]);
  expect(readFileSync(join(path, "left.txt"), "utf8")).toBe("by the failed turn");
  await ok("send", { sessionId: "writer", runId: "wake", text: "and now this" });
  await until("the wake", () => requests.length === 3);
  expect(events.filter(event => event.event === "intent").map(event => "continues" in event ? event.continues : null)).toEqual([null, first.dispatchId, null]);
  expect(threads[2]).toEqual(["thread/start", undefined]);
  expect(requests[2].input[0].text).toContain("hello");
});

test("a private turn that hit a limit goes on in its Codex thread once the hub sends for it", async () => {
  const { service, ok, done, events, hosts, requests, threads } = await protectedFixture(true, [failed["429"]]);
  await ok("launch", protectedLaunch);
  await until("run failed", () => latest(service)?.status === "failed");
  const text = "Continue where you left off; the usage limit has reset.";
  await ok("send", { sessionId: "writer", runId: "second", taskAttempt: 1, text });
  await done();
  expect(hosts[1]).toMatchObject({ runId: "second", alias: null, generation: hosts[0].generation, attempt: 1 });
  expect(threads[1]).toEqual(["thread/resume", "thread"]);
  expect(requests[1].input).toEqual([{ type: "text", text, text_elements: [] }]);
  expect(events.filter(event => event.event === "intent")[1]).toMatchObject({ continues: hosts[0].dispatchId, runId: "second" });
});

test("a private turn isn't carried on once the supervisor says the attempt's tries are spent", async () => {
  const { service, ok, requests } = await protectedFixture(true, [failed["503"]], {}, true);
  await ok("launch", protectedLaunch);
  await until("run failed", () => latest(service)?.status === "failed");
  expect(latest(service)?.failure).toMatchObject({ class: "tries_spent", apiStatus: 503 });
  expect(requests).toHaveLength(1);
});

test("a private turn stopped while it waits to go on has no dispatch to abort", async () => {
  const { service, ok, events } = await protectedFixture(true, [failed["503"]], { retryScheduleMs: undefined });
  await ok("launch", protectedLaunch);
  await until("the node's retry", () => retryItem(service, 1));
  await ok("interrupt", { sessionId: "writer" });
  await until("run stopped", () => latest(service)?.status === "interrupted");
  expect(events.map(event => event.event)).not.toContain("aborted");
});

test("offline Bench disposes a kept checkout exactly once, including at shutdown", async () => {
  const { ok, done, events, service, path } = await protectedFixture(true);
  await ok("launch", protectedLaunch);
  await done();
  writeFileSync(join(path, "dirty.txt"), "keep this");
  expect(await refusal(ok("stop", { sessionId: "writer", removeWorktree: true }))).toThrow("uncommitted changes");
  await service.shutdown();
  expect(events.filter(event => event.event === "retained")).toHaveLength(1);
});

test("offline Bench can shut down after a refused pre-commit verification", async () => {
  const { ok, qa, events, service } = await protectedFixture(true);
  qa.verify = async () => ({ ok: false });
  expect(await refusal(ok("launch", protectedLaunch))).toThrow("verification refused");
  await service.shutdown();
  expect(events.filter(event => event.event === "retained")).toHaveLength(1);
});

test("offline Bench refuses even an apparent Codex completion without the protected post-send witness", async () => {
  const { ok, service, requests } = await protectedFixture(false);
  expect(await refusal(ok("launch", protectedLaunch))).toThrow("turn acceptance");
  expect(requests).toHaveLength(1);
  expect(service.store.session("writer")?.local.bench?.ready).not.toBe(true);
});

test("private Git hands off the distinct protected profile", async () => {
  const { bench, ok, done, hosts } = await protectedFixture(true);
  bench.profile = PRIVATE_GIT;
  await ok("launch", protectedLaunch);
  await done();
  expect(hosts[0].profile).toBe(PRIVATE_GIT);
});

test("offline Bench never falls back to ordinary projects, setup, or non-Codex hosts", async () => {
  const { ok, hosts, root } = await protectedFixture(true);
  expect(await refusal(ok("project_upsert", { projectId: "other", workspaceRoot: root, title: "other" }))).toThrow("offline Bench");
  expect(await refusal(ok("launch", { ...launch, setup }))).toThrow("staged project");
  expect(await refusal(ok("launch", launch))).toThrow("supports only assigned Codex");
  expect(hosts).toEqual([]);
});

test("the pre-commit intent survives a refusal; incomplete and mismatched approvals never run setup", async () => {
  const { service, events, qa, ok, root } = await fixture();
  writeFileSync(join(root, ".git/hooks/post-checkout"), "#!/bin/sh\ntouch checkout-ran\n", { mode: 0o700 });
  for (const [index, reply] of [{ ok: false }, { head: "b".repeat(40) }, { gitlinksUnchanged: false }, { treeDigest: "" }].entries()) {
    const sessionId = `writer-${index}`;
    qa.verify = async event => ({ ...approved(event), ...reply });
    expect(await refusal(ok("launch", { ...launch, sessionId, setup, workspace: { ...workspace, branch: sessionId } }))).toThrow("verification refused");
    const records = events.filter(event => event.sessionId === sessionId);
    expect(records.map(event => event.event)).toEqual(["intent", "check", "failed", "retained"]);
    expect(records[0]).toMatchObject({ trialId: "trial", repoId: "repo", runId: "first", ...task });
    expect(existsSync(join(records[0]!.path, "setup-ran"))).toBe(false);
    expect(existsSync(join(records[0]!.path, "checkout-ran"))).toBe(false);
    expect(service.store.session(sessionId)).toBeUndefined();
    await ok("stop", { sessionId, removeWorktree: true });
    expect(events.at(-1)).toMatchObject({ event: "removed", generation: records[0]!.generation });
  }
  expect(await refusal(ok("launch", { ...launch, workspace: { ...workspace, branch: "invalid branch" } }))).toThrow();
  expect(events.slice(-2).map(event => event.event)).toEqual(["intent", "failed"]);
});

test("exclusive pre-dispatch hold can be aborted before session commit", async () => {
  const { service, events, qa, ok, root } = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  qa.verify = async event => { entered.resolve(); await release.promise; return approved(event); };
  const first = { ...launch, workspace: { type: "root" }, task: undefined };
  const starting = ok("launch", first);
  await entered.promise;
  expect(events[1]?.request).toMatchObject({ path: root, taskId: null, attempt: null, parentTaskId: null });
  expect(await refusal(ok("launch", { ...first, sessionId: "other" }))).toThrow("in progress");
  await ok("interrupt", { sessionId: "writer", runId: "first" });
  release.resolve();
  expect(await refusal(starting)).toThrow();
  expect(events.at(-1)?.event).toBe("aborted");
  expect(service.store.session("writer")).toBeUndefined();
});

test("no intent acknowledgment means no checkout; a stale acknowledgment cannot approve a changed HEAD", async () => {
  const { bench, qa, service, ok, path } = await fixture();
  const journal = bench.exchange;
  bench.exchange = async () => ({});
  expect(await refusal(ok("launch", launch))).toThrow("journal refused");
  expect(existsSync(path)).toBe(false);
  bench.exchange = journal;
  qa.verify = async event => {
    await git(path, ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "moved"]);
    return approved(event);
  };
  expect(await refusal(ok("launch", { ...launch, setup }))).toThrow("verification refused");
  expect(existsSync(join(path, "setup-ran"))).toBe(false);
  expect(service.store.session("writer")).toBeUndefined();
});

test("a silent verifier times out and never releases setup", async () => {
  const { events, qa, ok, root, path } = await fixture();
  const socket = join(root, "qa.sock");
  const server = createServer(client => client.resume());
  await new Promise<void>(resolve => server.listen(socket, resolve));
  try {
    qa.verify = event => exchange(event, socket, 20);
    expect(await refusal(ok("launch", { ...launch, setup }))).toThrow("timed out");
    expect(await refusal(ok("launch", launch))).toThrow("verification already in progress");
    expect(await refusal(ok("stop", { sessionId: "writer", removeWorktree: true }))).toThrow("in use");
    expect(events.at(-1)?.event).toBe("failed");
    expect(existsSync(join(path, "setup-ran"))).toBe(false);
  } finally { server.close(); }
});

test("duplicate sends share the refusal and preview restart cannot bypass pending verification", async () => {
  const { qa, ok, call, done, reasons, path } = await fixture();
  await ok("launch", launch);
  await done();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  qa.verify = async () => { entered.resolve(); await release.promise; return { ok: false }; };
  const send = { sessionId: "writer", runId: "next", text: "again" };
  const first = call("send", send);
  await entered.promise;
  const retry = call("send", send);
  expect(await refusal(ok("preview_serve", { thread: "writer", port: 59439, command: "touch preview-test", start: true }))).toThrow("Bench previews");
  release.resolve();
  for (const reply of await Promise.all([first, retry])) expect(reply.result).toMatchObject({ err: { message: "Bench verification refused" } });
  expect(reasons()).toEqual(["fresh", "handoff", "reuse"]);
  expect(existsSync(join(path, "preview-test"))).toBe(false);
});

test("a failed ready receipt stops the newly started host", async () => {
  const { service, bench, ok, events } = await fixture();
  const journal = bench.exchange;
  bench.exchange = async event => event.event === "ready" ? { ok: false } : journal(event);
  expect(await refusal(ok("launch", launch))).toThrow("journal refused");
  expect(service.places()).toEqual({});
  expect(events.at(-1)?.event).toBe("failed");
});

test("an interrupt during ready journaling stops the new host without handing off", async () => {
  const { service, bench, ok, call, events } = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const journal = bench.exchange;
  bench.exchange = async event => {
    if (event.event === "ready") {
      entered.resolve();
      await release.promise;
    }
    return journal(event);
  };
  const launching = call("launch", launch);
  await entered.promise;
  await ok("interrupt", { sessionId: "writer", runId: "first" });
  expect(service.places()).toEqual({});
  release.resolve();
  expect((await launching).result).toHaveProperty("err");
  expect(events.at(-1)?.event).toBe("aborted");
  expect(service.store.runs("writer")[0]?.startedAt).toBeUndefined();
});

test("interrupt while the gated host starts stops it before registration", async () => {
  const { service, ok, call, events } = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const start = processPlace.start;
  const spy = spyOn(processPlace, "start").mockImplementationOnce(async input => {
    const link = await start(input);
    entered.resolve();
    await release.promise;
    return link;
  });
  try {
    const launching = call("launch", launch);
    await entered.promise;
    const interrupt = ok("interrupt", { sessionId: "writer", runId: "first" });
    release.resolve();
    await interrupt;
    expect((await launching).result).toHaveProperty("err");
    expect(spy.mock.calls[0]![0].env).toMatchObject({ FLEETD_BENCH_GATE: "1", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
    expect(spy.mock.calls[0]![0].args).toContain("Monitor");
    expect(service.places()).toEqual({});
    expect(events.at(-1)?.event).toBe("aborted");
  } finally { release.resolve(); spy.mockRestore(); }
});

test("another root session must verify as reuse of the existing generation", async () => {
  const { ok, events, reasons } = await fixture();
  const first = { ...launch, ahead: true, workspace: { type: "root" } };
  await ok("launch", first);
  await ok("stop", { sessionId: "writer" });
  await ok("launch", { ...first, sessionId: "next" });
  expect(reasons()).toEqual(["fresh", "reuse"]);
  expect(new Set(events.map(event => event.generation)).size).toBe(1);
});

test("setup follows approval; handoff is a second veto before the host starts", async () => {
  const { qa, events, reasons, service, ok, path } = await fixture();
  qa.verify = async event => {
    const handoff = event.request?.reason === "handoff";
    expect(existsSync(join(path, "setup-ran"))).toBe(handoff);
    return handoff ? { ok: false } : approved(event);
  };
  expect(await refusal(ok("launch", { ...launch, setup }))).toThrow();
  expect(await refusal(ok("launch", { ...launch, setup }))).toThrow("did not reach handoff");
  expect(reasons()).toEqual(["fresh", "handoff"]);
  expect(events.at(-1)?.event).toBe("failed");
  expect(service.places()).toEqual({});
});

test("live reuse and takeover recheck the same generation and preserve edits", async () => {
  const { qa, events, reasons, ok, done, service, path } = await fixture();
  await ok("launch", launch);
  await done();
  expect(service.places()).toEqual({ writer: "local" });
  writeFileSync(join(path, "edit"), "keep");
  await ok("send", { sessionId: "writer", runId: "again", taskAttempt: 2, text: "again" });
  await done();
  expect(events.find(event => event.event === "ready" && event.runId === "again")).toMatchObject({ ...task, attempt: 2 });
  qa.verify = async event => event.request?.reason === "handoff" ? { ok: false } : approved(event);
  expect(await refusal(ok("send", { sessionId: "writer", runId: "refused", text: "blocked" }))).toThrow("verification refused");
  expect(service.store.session("writer")?.summary.latestRun?.status).toBe("failed");
  await ok("stop", { sessionId: "writer" });
  qa.verify = async event => approved(event);
  await ok("launch", { ...launch, sessionId: "replacement", runId: "take", workspace: { ...workspace, fromSession: "writer" } });
  await done("replacement");
  expect(readFileSync(join(path, "edit"), "utf8")).toBe("keep");
  expect(reasons()).toEqual(["fresh", "handoff", "reuse", "handoff", "reuse", "handoff", "takeover", "handoff"]);
  expect(new Set(events.map(event => event.generation)).size).toBe(1);
});

test("confirmed removal and restore have different generations; restore refusal precedes setup", async () => {
  const { qa, events, reasons, ok, done, path } = await fixture();
  await ok("launch", { ...launch, setup });
  await done();
  rmSync(join(path, "setup-ran"));
  await ok("stop", { sessionId: "writer", removeWorktree: true });
  expect(events.at(-1)?.event).toBe("removed");
  expect(existsSync(path)).toBe(false);
  qa.verify = async () => ({ ok: false });
  expect(await refusal(ok("send", { sessionId: "writer", runId: "restore", text: "again" }))).toThrow("verification refused");
  expect(reasons().at(-1)).toBe("restore");
  expect(events.at(-1)?.generation).not.toBe(events[0]?.generation);
  expect(existsSync(join(path, "setup-ran"))).toBe(false);
});

test("a refused gitlink checkout remains owned for safe cleanup and verified retry", async () => {
  const { root, events, ok, done, path, qa, reasons } = await fixture();
  const head = (await git(root, ["rev-parse", "HEAD"])).trim();
  await git(root, ["update-index", "--add", "--cacheinfo", `160000,${head},dependency`]);
  await git(root, ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", "dependency"]);
  qa.verify = async () => ({ ok: false });
  expect(await refusal(ok("launch", launch))).toThrow("verification refused");
  expect(events.at(-1)).toMatchObject({ event: "retained", gitlinks: true });
  expect(await refusal(ok("stop", { sessionId: "writer", removeWorktree: true }))).toThrow();
  expect(events.at(-1)).toMatchObject({ event: "retained", gitlinks: true });
  qa.verify = async event => approved(event);
  await ok("launch", launch);
  await done();
  expect(reasons()).toEqual(["fresh", "reuse", "handoff"]);
  expect(new Set(events.map(event => event.generation)).size).toBe(1);
  expect(await refusal(ok("stop", { sessionId: "writer", removeWorktree: true }))).toThrow();
  expect(existsSync(path)).toBe(true);
  expect(events.at(-1)).toMatchObject({ event: "retained", gitlinks: true });
});

test("another project is not gated and best-effort setup still dispatches", async () => {
  const { root, events, ok, done } = await fixture();
  await ok("project_upsert", { projectId: "ordinary", workspaceRoot: root, title: "ordinary" });
  await ok("launch", { ...launch, projectId: "ordinary", setup: { commands: ["false"] } });
  await done();
  expect(events).toEqual([]);
});

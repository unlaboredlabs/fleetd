// A host survives a node restart. A queued send and the tags riding it must survive too, without a second send.
import { expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as installation from "../../src/node/runner/codex_install.ts";
import { RETRY_MESSAGE, SessionService } from "../../src/node/sessions/index.ts";
import { Steers } from "../../src/node/sessions/steers.ts";
import type { SteerReceipt } from "../../src/node/sessions/types.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./session-kit.ts";

test("OpenAI prompt dispatch, stopping and an unrelated model input do not confirm a queued steer", () => {
  const receipts: SteerReceipt[] = [];
  const steers = new Steers((r) => receipts.push(r));
  steers.track("devbox", "r1", "S1", true);
  steers.sendNow("r1", "stopped", "tool");
  steers.started("r1", "r1", true);
  steers.seen(["old"]);
  steers.text("old", "m1", "Other reply");
  expect(receipts).toEqual([]);
  steers.ended("r1", false);
  steers.seen(["r1"]);
  expect(receipts.map((r) => r.stage)).toEqual(["failed"]);
  steers.track("devbox", "r2", "S2", true);
  steers.started("r2", "r2", true);
  steers.seen(["r2"]);
  steers.seen(["r2"]);
  steers.text("r2", "m2", "The answer");
  steers.ended("r2", true);
  expect(receipts.slice(1)).toMatchObject([
    { steerId: "S2", stage: "delivered", seenAt: expect.any(String), how: "boundary" },
    { steerId: "S2", stage: "acknowledged", messageId: "m2" },
  ]);
});

test("without Seen only the successful run's own reply counts, not a streamed error or a previous turn", () => {
  const receipts: SteerReceipt[] = [];
  const steers = new Steers((r) => receipts.push(r));
  for (const id of ["error", "success"]) {
    steers.track("devbox", id, "S1", true);
    steers.started(id, id, true);
    steers.text(id, "first", "checking");
    steers.text(id, "last", id);
    expect(receipts.some((r) => r.runId === id)).toBe(false);
    steers.ended(id, id === "success");
  }
  expect(receipts).toMatchObject([
    { runId: "error", stage: "failed" },
    { runId: "success", stage: "delivered" },
    { runId: "success", stage: "acknowledged", messageId: "last", excerpt: "success" },
  ]);
});

test("adoption keeps pending and running steer receipts bound to the same runs, including riders and withdrawal", async () => {
  const home = tempHome();
  const repo = join(home.dir, "repo");
  gitRepo(repo);
  const config = sessionConfig(home.dir);
  let service = await SessionService.start(config);
  const { ok } = hubCalls(() => service);
  const sessionId = "devbox-agent";
  const send = (runId: string, text: string, id: string, riders?: string[]) => ok("send", { sessionId, runId, text, mode: "boundary", steer: { id, riders } });
  const receipts = () => service.store.steerEventsAfter(0).flatMap(({ event: e }) => e.type === "steer" ? [`${e.runId} ${e.steerId} ${e.stage}`] : []);
  const pending = () => service.store.session(sessionId)?.summary.pendingPermission;
  const restart = async () => {
    const pid = service.store.session(sessionId)?.local.pid;
    await service.shutdown();
    service = await SessionService.start(config);
    expect(service.store.session(sessionId)?.local.pid).toBe(pid);
  };
  try {
    await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
    await ok("launch", { sessionId, projectId: "p1", prompt: "start", runId: "initial", runtimeMode: "approval-required", workspace: { type: "root" } });
    await until("initial turn", () => service.store.session(sessionId)?.summary.latestRun?.status === "completed");
    await send("active", "ask: test", "S1");
    const ask = await until("approval", pending);
    await send("pending", "second", "S3", ["S2"]);
    await send("cancel", "third", "S4");
    expect(receipts()).toEqual(["active S1 delivered"]);
    await restart();
    expect((await send("pending", "second", "S3", ["S2"])).queued).toBe(true);
    expect((await ok("withdraw", { sessionId, runId: "cancel" })).cancelled).toBe(true);
    await ok("answer", { sessionId, requestId: ask.requestId, decision: { behavior: "allow" } });
    await until("pending answer", () => service.store.runs(sessionId).find((r) => r.id === "pending")?.status === "completed");
    await restart();
    expect(receipts()).toEqual([
      "active S1 delivered", "cancel S4 withdrawn", "active S1 acknowledged",
      "pending S2 delivered", "pending S3 delivered", "pending S2 acknowledged", "pending S3 acknowledged",
    ]);
    expect(service.store.newestMessages(sessionId, 20)[0].filter((m) => m.role === "assistant").map((m) => m.runId)).toEqual(["initial", "active", "pending"]);
  } finally {
    await service.stopAll();
    home.done();
  }
}, 30_000);

test("a steer sent while the initial host is starting survives the spawn commit", async () => {
  const home = tempHome();
  const repo = join(home.dir, "repo");
  gitRepo(repo);
  const gate = join(home.dir, "gate");
  const entered = join(home.dir, "entered");
  const wrapper = join(home.dir, "host");
  const config = sessionConfig(home.dir);
  expect(Bun.spawnSync(["mkfifo", gate]).exitCode).toBe(0);
  writeFileSync(wrapper, `#!/bin/sh\n: > '${entered}'\nread release < '${gate}'\nexec '${config.fleetd[0]}' "$@"\n`, { mode: 0o755 });
  config.fleetd = [wrapper];
  const service = await SessionService.start(config);
  const { ok } = hubCalls(() => service);
  const sessionId = "devbox-spawning";
  try {
    service.attach(() => {});
    await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
    const launch = ok("launch", { sessionId, projectId: "p1", prompt: "start", runId: "initial", runtimeMode: "full-access", workspace: { type: "root" } });
    await until("the host to reach the gate", () => existsSync(entered));
    const send = ok("send", { sessionId, runId: "second", text: "answer", mode: "boundary", steer: { id: "S1" } });
    await until("the send to be recorded", () => service.store.session(sessionId)?.local.steerTracks?.length);
    writeFileSync(gate, "go\n");
    await Promise.all([launch, send]);
    await until("the answer", () => service.store.runs(sessionId).some((r) => r.id === "second" && r.status === "completed"));
    expect(service.store.steerEventsAfter(0).map((f) => f.event)).toMatchObject([
      { runId: "second", steerId: "S1", stage: "delivered" },
      { runId: "second", steerId: "S1", stage: "acknowledged" },
    ]);
  } finally {
    await service.stopAll();
    home.done();
  }
}, 30_000);


// Use the session host fixture on the OpenAI launch path. Its runs emit RunStarted and answers, but
// no Seen, so the node must correlate every reply with the exact attempt that carried the input.
async function taggedSession(prompt: string, delayMs = 50, appServer?: string) {
  const home = tempHome();
  const repo = join(home.dir, "repo");
  gitRepo(repo);
  const cfg = sessionConfig(home.dir, { retryScheduleMs: [delayMs] });
  const sessionId = "devbox-linked";
  let bin = "/bin/true";
  if (appServer) {
    bin = join(home.dir, "server");
    writeFileSync(bin, `#!${process.execPath}\n${appServer}`, { mode: 0o755 });
    cfg.fleetd = [process.execPath, join(import.meta.dir, "../../src/main.ts")];
  }
  const ensure = spyOn(installation, "ensureCodex").mockResolvedValue(bin);
  const found = spyOn(installation, "foundCodex").mockReturnValue(bin);
  let node = await SessionService.start(cfg);
  const { ok } = hubCalls(() => node);
  node.attach(() => {});
  writeFileSync(join(cfg.home, "openai-key.json"), JSON.stringify({ value: "devbox-test" }), { mode: 0o600 });
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
  await ok("launch", { sessionId, projectId: "p1", runtimeMode: "approval-required", workspace: { type: "root" }, prompt, runId: "initial", role: "worker", profile: "gpt", model: "gpt-6.3-astra", effort: "high", modelAccount: { provider: "openai", account: { kind: "hub" } } });
  const row = () => node.store.session(sessionId)!;
  const status = (id: string, state: string) => until(`${id} ${state}`, () => node.store.runs(sessionId).some((r) => r.id === id && r.status === state));
  const send = (runId: string, text: string, riders?: string[]) => ok("send", { sessionId, runId, text, mode: "boundary", steer: { id: `tag-${runId}`, riders } });
  const receipts = () => node.store.steerEventsAfter(0).flatMap(({ event: e }) => e.type === "steer" ? [e] : []);
  const replies = () => node.store.newestMessages(sessionId, 20)[0].filter((m) => m.role === "assistant").map((m) => [m.runId, m.text]);
  const answer = () => ok("answer", { sessionId, requestId: row().summary.pendingPermission!.requestId, decision: { behavior: "allow" } });
  const restart = async (loseHost = false) => {
    const pid = row().local.pid!;
    await node.shutdown();
    if (loseHost) process.kill(pid, "SIGTERM"); // only the stand-in host in this fixture's temporary home
    node = await SessionService.start(cfg);
    node.attach(() => {});
    if (!loseHost) expect(row().local.pid).toBe(pid);
  };
  const stop = async () => {
    await node.stopAll();
    ensure.mockRestore();
    found.mockRestore();
    home.done();
  };
  return { repo, row, status, send, receipts, replies, answer, restart, stop };
}

test("a successful generic retry cannot confirm a refused tagged prompt", async () => {
  const s = await taggedSession("hi");
  try {
    await s.status("initial", "completed");
    await s.send("first", "flaky: connection refused");
    await s.status("first", "completed");
    expect(s.replies()).toEqual([["initial", "ok: hi"], ["first", `ok: ${RETRY_MESSAGE}`]]);
    expect(s.receipts().map((r) => [r.runId, r.stage])).toEqual([["first", "failed"]]);
  } finally {
    await s.stop();
  }
});

test("adoption during retry backoff credits the actual in-flight turn and settles the wait", async () => {
  const s = await taggedSession("hi", 30_000);
  try {
    await s.status("initial", "completed");
    await Promise.all([s.send("second", "flaky: connection refused"), s.send("third", "ask: test")]);
    await until("the third turn's approval", () => s.row().summary.pendingPermission);
    await s.restart();
    expect(s.row().summary.pendingPermission?.requestId).toBe("req-third");
    expect(s.row().local.pumpRunId).toBe("third");
    expect(s.row().local.retryWaits?.map((w) => w.runId)).toEqual(["second"]);
    await s.answer();
    await s.status("third", "completed");
    expect(s.receipts().filter((r) => r.stage === "acknowledged")).toMatchObject([{ runId: "third", messageId: "msg-third", excerpt: "ok: ask: test" }]);
    await s.send("last", "hi"); // releases the earlier retry without waiting for its delay
    await s.status("last", "completed");
    await until("all retries settled", () => !s.row().summary.activeRunId, 5000);
    expect(s.replies().slice(-2)).toEqual([["second", `ok: ${RETRY_MESSAGE}`], ["last", "ok: hi"]]);
    expect(s.receipts().filter((r) => r.runId === "second").map((r) => r.stage)).toEqual(["failed"]);
    expect(s.row().local.steerTracks).toBeUndefined();
  } finally {
    await s.stop();
  }
});

test("recovery attributes the queued input together with the new run through adoption", async () => {
  const s = await taggedSession("ask: test");
  try {
    await until("the tool approval", () => s.row().summary.status === "waiting");
    await s.send("queued", "earlier");
    await s.restart(true);
    await until("host loss", () => !s.row().summary.activeRunId);
    await s.send("recover", "ask: follow-up");
    await until("recovered turn", () => s.row().summary.pendingPermission);
    expect(s.row().summary.turnRunIds).toEqual(["queued", "recover"]);
    await s.restart();
    expect(s.row().summary.turnRunIds).toEqual(["queued", "recover"]);
    await s.answer();
    await s.status("recover", "completed");
    expect(s.replies()).toEqual([["recover", "ok: earlier\n\nask: follow-up"]]);
  } finally {
    await s.stop();
  }
}, 30_000);

test("host loss keeps queued steer and rider receipts with the text until recovery runs", async () => {
  const s = await taggedSession("ask: test");
  try {
    await until("the tool approval", () => s.row().summary.status === "waiting");
    await s.send("queued", "answer 42", ["rider"]);
    await s.restart(true);
    await until("the old process to end", () => !s.row().summary.activeRunId);
    expect(s.replies()).toEqual([]);
    expect(s.receipts()).toMatchObject([
      { runId: "queued", steerId: "rider", stage: "queued", heldForRecovery: true },
      { runId: "queued", steerId: "tag-queued", stage: "queued", heldForRecovery: true },
    ]);
    await s.send("recover", "carry on");
    await s.status("recover", "completed");
    expect(s.replies()).toEqual([["recover", "ok: answer 42\n\ncarry on"]]);
    for (const id of ["rider", "tag-queued"]) {
      expect(s.receipts().filter((r) => r.steerId === id).map((r) => [r.runId, r.stage])).toEqual([["queued", "queued"], ["queued", "delivered"], ["queued", "acknowledged"]]);
    }
    expect(s.row().local.steerTracks).toBeUndefined();
  } finally {
    await s.stop();
  }
});


test("host loss after adoption closes a tool turn but preserves another run's scheduled retry", async () => {
  const s = await taggedSession("hi", 30_000);
  try {
    await s.status("initial", "completed");
    await Promise.all([s.send("second", "flaky: connection refused"), s.send("third", "ask: test")]);
    await until("the third turn's approval", () => s.row().summary.pendingPermission);
    await s.restart();
    process.kill(s.row().local.pid!, "SIGKILL"); // only this fake host; no terminal frames
    await until("host gone", () => !s.row().local.pid);
    await s.send("last", "hi");
    await s.status("last", "completed");
    await s.status("second", "completed");
    expect(s.row().summary.activeRunId).toBeUndefined();
    expect(s.receipts().filter((r) => r.runId === "third").map((r) => r.stage)).toEqual(["failed"]);
    expect(s.replies().slice(-2)).toEqual([["second", `ok: ${RETRY_MESSAGE}`], ["last", "ok: hi"]]);
  } finally {
    await s.stop();
  }
});

// A real session host and Codex driver, with only the app-server process replaced. Fail the
// first thread/resume before it can accept a turn, and record exactly which inputs reach turn/start.
const refuseOnce = `
import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
const emit = m => console.log(JSON.stringify(m));
for await (const line of console) {
  const { method, id, params: p } = JSON.parse(line);
  if (method === 'initialize') emit({ id, result: {} });
  if (method === 'thread/start' || method === 'thread/resume') {
    if (existsSync('refuse')) {
      unlinkSync('refuse');
      appendFileSync('turns', 'open refused\\n');
      emit({ id, error: { message: 'connection refused', data: { codexErrorInfo: 'httpConnectionFailed' } } });
      continue;
    }
    emit({ id, result: { modelProvider: 'fleetd', model: p.model, approvalPolicy: 'untrusted', approvalsReviewer: 'user', thread: { id: 't', cliVersion: '1' } } });
  }
  if (method === 'turn/steer') emit({ id, error: { message: 'busy' } });
  if (method !== 'turn/start') continue;
  const text = p.input.at(-1).text, turnId = p.clientUserMessageId;
  appendFileSync('turns', JSON.stringify(text) + '\\n');
  emit({ id, result: { turn: { id: turnId } } });
  const event = (method, x) => emit({ method, params: { threadId: 't', turnId, ...x } });
  event('item/completed', { item: { id: 'u', type: 'userMessage', clientId: turnId } });
  if (text === 'cmd echo first') {
    emit({ id: 900, method: 'item/commandExecution/requestApproval', params: { threadId: 't', turnId, itemId: 'x', command: 'echo first', cwd: process.cwd() } });
    continue;
  }
  event('turn/completed', { turn: { id: turnId, status: 'completed', items: [{ type: 'agentMessage', id: 'm', phase: 'final_answer', text: 'ok: ' + text }] } });
}`;

test("a recovery retry known not to have started includes the queued input it acknowledges", async () => {
  const s = await taggedSession("cmd echo first", 800, refuseOnce);
  try {
    await until("tool approval", () => s.row().summary.pendingPermission);
    await s.send("queued", "answer 42", ["rider"]);
    await s.restart(true);
    await until("host gone", () => !s.row().summary.activeRunId);
    writeFileSync(join(s.repo, "refuse"), "");
    await s.send("recover", "carry on");
    await s.status("recover", "completed");
    expect(readFileSync(join(s.repo, "turns"), "utf8").trim().split("\n")).toEqual([
      JSON.stringify("cmd echo first"), "open refused", JSON.stringify("answer 42\n\ncarry on"),
    ]);
    expect(s.receipts().filter((r) => r.runId === "queued" && r.stage === "acknowledged").map((r) => r.steerId)).toEqual(["rider", "tag-queued"]);
    expect(s.row().local.carriedInputs).toBeUndefined();
  } finally {
    await s.stop();
  }
});

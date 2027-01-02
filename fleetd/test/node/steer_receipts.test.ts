// A host survives a node restart. A queued send and the tags riding it must survive too, without a second send.
import { expect, spyOn, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as installation from "../../src/node/runner/codex_install.ts";
import { RETRY_MESSAGE, SessionService } from "../../src/node/sessions/index.ts";
import { Inputs } from "../../src/node/sessions/inputs.ts";
import type { SteerReceipt } from "../../src/node/sessions/types.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./session-kit.ts";

test("OpenAI prompt dispatch, stopping and an unrelated model input do not confirm a queued steer", () => {
  const receipts: SteerReceipt[] = [];
  const inputs = new Inputs("devbox", (r) => receipts.push(r));
  inputs.accept("r1", ["S1"], true);
  inputs.sendNow("r1", "stopped", "tool");
  inputs.started("r1", "r1", true);
  inputs.seen(["old"]);
  inputs.text("old", "m1", "Other reply");
  expect(receipts).toEqual([]);
  inputs.ended("r1", false);
  inputs.seen(["r1"]);
  expect(receipts.map((r) => r.stage)).toEqual(["failed"]);
  inputs.accept("r2", ["S2"], true);
  inputs.started("r2", "r2", true);
  inputs.seen(["r2"]);
  inputs.seen(["r2"]);
  inputs.text("r2", "m2", "The answer");
  inputs.ended("r2", true);
  expect(receipts.slice(1)).toMatchObject([
    { steerId: "S2", stage: "delivered", seenAt: expect.any(String), how: "boundary" },
    { steerId: "S2", stage: "acknowledged", messageId: "m2" },
  ]);
});

test("a start leaves its copy of the brief in a note for the next: the message that came with the brief can't be taken back, nor told that it won't go in", () => {
  const receipts: SteerReceipt[] = [];
  let brief = "the brief\n\nand count them";
  const inputs = new Inputs("devbox", (r) => receipts.push(r), [], { runId: () => "r1", cut: () => (brief = "the brief"), copied: () => false, atWork: () => false });
  inputs.accept("r1", ["S1"], false, "and count them");
  inputs.hold("r1");
  expect(inputs.inOneText("r1")).toBe(false);
  inputs.note(`You go on on another account. Your brief:\n\n${brief}`);
  expect(inputs.inOneText("r1")).toBe(true);
  inputs.closeHeld("the agent ended before it took this in", true);
  expect(receipts.map((r) => r.stage)).toEqual(["queued", "unacknowledged"]);
  // The note can't be recalled; what later starts read has it no more.
  expect(brief).toBe("the brief");
});

test("the message that came with the brief is sent again under another run while a start has the brief: it is that run's now, and no later start reads it in the brief", () => {
  let brief = "the brief\n\nand count them";
  const inputs = new Inputs("devbox", () => {}, [], { runId: () => "r1", cut: () => (brief = "the brief"), copied: () => true, atWork: () => false });
  inputs.accept("r1", ["S1"], false, "and count them");
  inputs.hold("r1");
  inputs.accept("r2", ["S1"]);
  expect(brief).toBe("the brief");
  expect(inputs.held.map((i) => i.runId)).toEqual(["r1"]);
});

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
    await until("the send to be recorded", () => service.store.session(sessionId)?.local.inputs?.some((i) => i.steers.includes("S1")));
    writeFileSync(gate, "go\n");
    await Promise.all([launch, send]);
    await until("the answer", () => service.store.runs(sessionId).some((r) => r.id === "second" && r.status === "completed"));
    expect((await service.store.steerEventsAfter(0)).map((f) => f.event)).toMatchObject([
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
  const receipts = async () => (await node.store.steerEventsAfter(0)).flatMap(({ event: e }) => e.type === "steer" ? [e] : []);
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
    expect((await s.receipts()).map((r) => [r.runId, r.stage])).toEqual([["first", "failed"]]);
  } finally {
    await s.stop();
  }
});

test("host loss keeps queued steer and rider receipts with the text until recovery runs", async () => {
  const s = await taggedSession("ask: test");
  try {
    await until("the tool approval", () => s.row().summary.status === "waiting");
    await s.send("queued", "answer 42", ["rider"]);
    await s.restart(true);
    await until("the old process to end", () => !s.row().summary.activeRunId);
    expect(s.replies()).toEqual([]);
    expect(await s.receipts()).toMatchObject([
      { runId: "queued", steerId: "rider", stage: "queued", heldForRecovery: true },
      { runId: "queued", steerId: "tag-queued", stage: "queued", heldForRecovery: true },
    ]);
    await s.send("recover", "carry on");
    await s.status("recover", "completed");
    expect(s.replies()).toEqual([["recover", expect.stringMatching(/^ok: fleetd: .* it isn't known whether you got it\. .*\n\nanswer 42\n\ncarry on$/)]]);
    for (const id of ["rider", "tag-queued"]) {
      expect((await s.receipts()).filter((r) => r.steerId === id).map((r) => [r.runId, r.stage])).toEqual([["queued", "queued"], ["queued", "delivered"], ["queued", "acknowledged"]]);
    }
    expect(s.row().local.inputs).toEqual([]);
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
    expect((await s.receipts()).filter((r) => r.runId === "third").map((r) => r.stage)).toEqual(["failed"]);
    expect(s.replies().slice(-2)).toEqual([["second", `ok: ${RETRY_MESSAGE}`], ["last", "ok: hi"]]);
  } finally {
    await s.stop();
  }
});

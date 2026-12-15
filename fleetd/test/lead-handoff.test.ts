// An isolated hub wired to a real node session service. Only the provider is a stand-in. Exercise the same
// permission wait, queued send, superseding stop and ahead start the linked-machine path uses.
import { expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { approvals } from "../src/hub/approvals/index.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { mirror, run, send } from "../src/hub/chat/flow.ts";
import { chat } from "../src/hub/chat/index.ts";
import { accounts } from "../src/hub/claude_accounts/tools.ts";
import { executors, type NodeToHubSession } from "../src/hub/executor/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { start } from "../src/hub/leads/loops.ts";
import { link } from "../src/hub/link/server.ts";
import { ModelAccountStore, providerFor } from "../src/hub/model_accounts/index.ts";
import { switches } from "../src/hub/projects/models.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { leadProfileOf, picks, view } from "../src/hub/projects/picks.ts";
import { writeQueue } from "../src/hub/queue/index.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { wireUsage } from "../src/hub/usage/loops.ts";
import { usage } from "../src/hub/usage/wire.ts";
import { loadOrCreateBoxKey } from "../src/node/identity.ts";
import { SessionService } from "../src/node/sessions/index.ts";
import type { SessionOutput, SessionSummary } from "../src/shared/sessions.ts";
import { CAP_CLAUDE_ACCOUNTS, CAP_EXACT_LEAD, CAP_LAUNCH_AHEAD, CAP_MODEL_ACCOUNTS, CAP_PROFILE_NAMES } from "../src/shared/node_link.ts";
import { caller, testHub } from "./hub-helpers.ts";
import { gitRepo, hubCalls, sealer, sessionConfig, until } from "./node/session-kit.ts";

const r = { machineId: "devbox", projectId: "shop" };
const owner = caller("admin", true, { personId: "p_ada", name: "Ada" });

test.each(["bot", "workspace"])("switching a limited lead before its first launch answers held and new messages once, in order: %s", async (scenario) => {
  const fixture = testHub(Date.now());
  const { hub, home } = fixture;
  const { machineId, projectId } = r;
  const executor = executors(hub);
  const repo = join(home, "repo");
  gitRepo(repo);
  const boxKey = loadOrCreateBoxKey(join(home, "node"));
  const node = await SessionService.start(sessionConfig(home, { boxKey }));
  try {
    const { ok } = hubCalls(() => node);
    await ok("project_upsert", { projectId, title: "Shop", workspaceRoot: repo });
    const { fingerprint } = await ok("claude_account_secret", { account: { kind: "hub" }, set: { sealed: sealer(boxKey)("sk-test") } });
    const at = new Date(hub.clock.now()).toISOString();
    accounts(hub).putHubApi({ sealedOn: [{ machineId, fingerprint }], updatedAt: at });
    const member = caller("operate", true, { personId: "p_bo", name: "Bo" });
    hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_ada', 'Ada', 'owner', 0), ('p_bo', 'Bo', 'member', 0)");
    store(hub).machineUpsert({ machineId, name: machineId, nodeVersion: "1", status: "online", lastSeenAt: at });
    (link(hub) as unknown as { capabilities: Map<string, Set<string>> }).capabilities.set(machineId, new Set([CAP_PROFILE_NAMES, CAP_LAUNCH_AHEAD, CAP_EXACT_LEAD, CAP_MODEL_ACCOUNTS, CAP_CLAUDE_ACCOUNTS]));
    const runner = { runner: "claude", supported: "test", versionOk: true, login: "logged_in" } as const;
    node.attach((raw) => {
      if (raw.t !== "machine_event" && raw.t !== "thread_event") return;
      const frame = raw as NodeToHubSession;
      if (frame.t === "machine_event" && frame.event.type === "runner_info") return executor.handleFrame(machineId, { ...frame, event: { type: "runner_info", ...runner } });
      executor.handleFrame(machineId, frame);
    });
    executor.attach(machineId, {
      linkId: 1,
      send: (frame) => void node.handle(frame).then((out) => executor.handleFrame(machineId, { t: "session_reply", ...out })),
    });
    await executor.awaitLive(machineId);
    executor.rememberRunner(machineId, runner);
    executor.setRunnerReady(machineId, true);
    const model = "gemini-4-neon";
    switches(hub).set(model, true);
    const scope = scenario === "workspace" ? undefined : r;
    picks(hub).set(scope, "leads", { model, reasoning: "high" });
    new ModelAccountStore(hub.db, providerFor("google")!).putSubscription("p_bo", { sealedOn: [{ machineId, fingerprint: "ab12cd34" }], connectedAt: at });
    start(hub);
    wireUsage(hub);
    void run(hub);
    const resumeAt = new Date(hub.clock.now() + 3_600_000).toISOString();
    events(hub).append({ type: "thread.usage_limited", machineId, threadId: "elsewhere", at, summary: "hit limit", data: { model, usageClass: "usage_limit", usageAccount: "google:p_bo", resumeAt } });
    await usage(hub).drain();
    const ask = (text: string) => send(hub, member, { projectRef: r, text, clientRequestId: text });
    for (const text of ["FIRST 391", "SECOND 42"]) {
      expect(await ask(text)).toMatchObject({ message: { payerWait: expect.stringContaining("Bo's Google account: at its limit") } });
    }
    expect(chat(hub).held(r)).toHaveLength(2);
    expect(leads(hub).get(r)).toBeUndefined();
    const history = () => chat(hub).page(r, undefined, undefined, 10).messages;
    const answers = () => history().filter((message) => message.author === "lead" && message.state === "final");
    const tools = new Registry();
    registerAll(tools);
    const saved = await tools.call(hub, owner, "ai_picks_set", { ...scope, part: "leads", pick: { model: "claude-opus-5-5", reasoning: "high" } });
    expect(saved).toHaveProperty("output");
    if (scenario === "workspace") await until("two answers without a new message", () => answers().length === 2, 5000);
    await ask("CONTROL 19");
    await until("three answers", () => answers().length >= 3, 5000);
    const threadId = leads(hub).get(r)!.threadId;
    expect(node.store.session(threadId)?.summary.model).toBe("claude-opus-5-5");
    expect(node.store.runs(threadId)).toHaveLength(3);
    expect(chat(hub).held(r)).toEqual([]);
    expect(history().some((message) => message.payerWait)).toBe(false);
    const messages = await executor.views.messages({ machineId, threadId });
    const replies = messages.filter((message) => message.role === "assistant");
    expect(replies.map((message) => message.text.match(/FIRST 391|SECOND 42|CONTROL 19/g))).toEqual([["FIRST 391"], ["SECOND 42"], ["CONTROL 19"]]);
  } finally {
    writeQueue(hub).stop();
    hub.shutdown.abort();
    executor.detach(machineId);
    await node.stopAll();
    fixture.done();
  }
}, 15_000);

test("saving a lead pick takes over an actual blocked session and its queued message once", async () => {
  const t = testHub(Date.now());
  const { hub, home } = t;
  const ex = executors(hub);
  const repo = join(home, "repo");
  gitRepo(repo);
  const bin = join(home, "agy");
  const log = join(home, "agy.log");
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "node/fake-agy.ts")}' "$@"\n`);
  chmodSync(bin, 0o755);
  const prior = process.env.FLEETD_AGY_BIN;
  process.env.FLEETD_AGY_BIN = bin;
  const node = await SessionService.start(sessionConfig(home, {
    baseEnv: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", AGY_LOG: log },
    fleetd: [process.execPath, join(import.meta.dir, "../src/main.ts")],
  }));
  try {
    const { call, ok } = hubCalls(() => node);
    const { machineId, projectId } = r;
    await ok("project_upsert", { projectId, title: "Shop", workspaceRoot: repo });
    hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_ada', 'Ada', 'owner', 0)");
    const at = new Date(t.clock.now()).toISOString();
    store(hub).machineUpsert({ machineId, name: machineId, nodeVersion: "1", status: "online", lastSeenAt: at });
    (link(hub) as unknown as { capabilities: Map<string, Set<string>> }).capabilities.set(machineId, new Set([CAP_PROFILE_NAMES, CAP_LAUNCH_AHEAD, CAP_EXACT_LEAD]));
    const old = "previous";
    const model = "gemini-4-neon";
    await ok("launch", { sessionId: old, projectId, role: "lead", profile: "google", model, effort: "high", runtimeMode: "approval-required", workspace: { type: "root" }, prompt: "cmd echo first", runId: "first" });
    const permission = await until("a permission prompt", () => node.store.session(old)?.summary.pendingPermission);
    node.attach((f) => {
      if (f.t === "machine_event" || f.t === "thread_event") ex.handleFrame(machineId, f as Parameters<typeof ex.handleFrame>[1]);
    });
    ex.attach(machineId, {
      linkId: 1,
      send: (f) => void node.handle(f).then((out) => ex.handleFrame(machineId, { t: "session_reply", ...out })),
    });
    await ex.awaitLive(machineId);
    const thread = { machineId, threadId: old };
    await until("the old session in the hub", () => ex.tracked(thread)?.pending);
    const area = leads(hub);
    area.records.leadPut({ projectRef: r, threadId: old, startedAt: at, sessionGeneration: 4 });
    area.records.leadProfilePut(r, old, "google", JSON.stringify({ model, effort: "high", fast: false }));
    picks(hub).set(r, "leads", { model, reasoning: "high" });
    start(hub);
    const card = approvals(hub).create({ projectRef: r, kind: "approval", text: "Run the example", at, atMs: t.clock.now(), permission: { ...permission, threadId: old } });
    let lateAnswer: ReturnType<typeof call> | undefined;
    const retire = node.handle.bind(node);
    node.handle = (frame) => {
      const stopped = retire(frame);
      if (frame.call.op === "stop" && frame.call.sessionId === old) {
        // The stop has marked the session superseded but the old process has not exited yet.
        lateAnswer = call("answer", { sessionId: old, requestId: permission.requestId, decision: { behavior: "allow" } });
      }
      return stopped;
    };
    expect(view(hub, r).leadRunning?.model).toBe(model);
    chat(hub).add(r, { author: "human", text: "check the example" });
    const input = { projectRef: r, clientRequestId: "second", text: "also check the docs" };
    await send(hub, owner, input);
    expect(node.store.runs(old).map((run) => run.status)).toContain("queued");
    const tools = new Registry();
    registerAll(tools);
    const next = "gemini-4-argon";
    switches(hub).set(next, true);
    const saved = await tools.call(hub, owner, "ai_picks_set", { ...r, part: "leads", pick: { model: next, reasoning: "high" } });
    expect(saved).toMatchObject({ output: { leadRestarting: true } });
    expect(approvals(hub).get(card.requestId)).toMatchObject({ state: "denied", answeredBy: "hub" });
    await until("the replacement session", () => {
      const error = area.switchError(r);
      if (error) throw new Error(error);
      return area.get(r)?.sessionGeneration === 5;
    });
    const threadId = area.get(r)!.threadId;
    expect(node.store.session(old)?.local.superseded).toBe(true);
    expect((await lateAnswer)?.result).toMatchObject({ err: { code: "not_found" } });
    expect(node.store.session(old)?.summary.pendingPermission).toBeUndefined();
    await until("the reply", () => {
      const run = node.store.session(threadId)?.summary.latestRun;
      if (run?.failure) throw new Error(run.failure.message);
      return run?.status === "completed";
    });
    await until("the actual runner model", () => view(hub, r).leadRunning?.model === next);
    expect(node.store.session(threadId)?.summary.leadModel).toBe(next);
    await mirror(hub, r, { machineId, threadId });
    expect(chat(hub).sinceHuman(r).map((m) => m.text)).toEqual(["hello"]);
    await send(hub, owner, input);
    expect(node.store.runs(threadId)).toHaveLength(1);
    const prompts = readFileSync(log, "utf8").split("\n").filter((line) => line.includes('"method":"session/prompt"'));
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.match(/also check the docs/g)).toHaveLength(1);
    expect(prompts[1]).toContain("check the example");
    expect(prompts[1]).not.toContain('"cmd echo first"');
  } finally {
    if (prior === undefined) delete process.env.FLEETD_AGY_BIN;
    else process.env.FLEETD_AGY_BIN = prior;
    writeQueue(hub).stop();
    hub.shutdown.abort();
    ex.detach(r.machineId);
    await node.stopAll();
    t.done();
  }
}, 30_000);

// A linked computer that first acknowledges the wrong model. Its next launch and runner Init are separate events.
test("a refused inherited cross-provider pin stays exact and an incorrect launch cannot answer", async () => {
  const t = testHub(Date.now());
  const { hub } = t;
  const { machineId, projectId } = r;
  const ex = executors(hub);
  const area = leads(hub);
  const at = new Date(t.clock.now()).toISOString();
  const old = "gemini-4-neon";
  const model = "claude-sonnet-5-5";
  const requested: (string | undefined)[] = [];
  const sent: string[] = [];
  let seq = 0;
  let actual: SessionSummary | undefined;
  const update = (session: SessionSummary) => ex.handleFrame(machineId, { t: "machine_event", seq: ++seq, at, event: { type: "session_updated", ...session } });
  try {
    hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_ada', 'Ada', 'owner', 0)");
    store(hub).machineUpsert({ machineId, name: machineId, nodeVersion: "1", status: "online", lastSeenAt: at });
    (link(hub) as unknown as { capabilities: Map<string, Set<string>> }).capabilities.set(machineId, new Set([CAP_PROFILE_NAMES, CAP_LAUNCH_AHEAD, CAP_EXACT_LEAD]));
    ex.attach(machineId, {
      linkId: 1,
      send: ({ id, call }) => {
        let ok: SessionOutput = { kind: "done" };
        if (call.op === "runner_info") ok = { kind: "runner_info", login: "logged_in", runner: "claude", versionOk: true, supported: "test" };
        if (call.op === "launch") {
          requested.push(call.model);
          actual = { sessionId: call.sessionId, projectId, title: "Lead", status: "idle", model: requested.length === 1 ? "claude-opus-5-5" : model, effort: "high", runtimeMode: call.runtimeMode, createdAt: at, updatedAt: at };
          ok = { kind: "launched", summary: actual };
        }
        if (call.op === "send") sent.push(call.sessionId);
        queueMicrotask(() => ex.handleFrame(machineId, { t: "session_reply", id, result: { ok } }));
      },
    });
    await ex.awaitLive(machineId);
    ex.setRunnerReady(machineId, true);
    ex.handleFrame(machineId, { t: "machine_event", seq: ++seq, at, event: { type: "snapshot", projects: [{ projectId, title: "Shop", workspaceRoot: "/devbox/shop", updatedAt: at }], sessions: [] } });
    await until("the project snapshot", () => store(hub).projectGet(r));
    picks(hub).set(undefined, "leads", { model, reasoning: "high" });
    leadProfileOf(hub, r);
    profiles(hub).refuse(model, "9999", "model not available");
    picks(hub).set(r, "leads", { model: old, reasoning: "high" });
    area.records.leadPut({ projectRef: r, threadId: "previous", startedAt: at, sessionGeneration: 3 });
    area.records.leadProfilePut(r, "previous", "google", JSON.stringify({ model: old, effort: "high", fast: false }));
    start(hub);
    const tools = new Registry();
    registerAll(tools);
    const drop = () => tools.call(hub, owner, "ai_picks_set", { ...r, part: "leads", pick: null });
    await drop();
    await until("the refusal", () => area.switchError(r));
    expect(view(hub, r)).toMatchObject({ leads: { model }, bot: {}, leadSwitchError: expect.stringContaining("did not start") });
    expect(view(hub, r).leadRunning).toBeUndefined();
    expect(sent).toEqual([]);
    await drop();
    await until("the replacement turn", () => sent.length === 1);
    expect(requested).toEqual([model, model]);
    expect(sent).toEqual([actual!.sessionId]);
    expect(view(hub, r).leadRunning).toBeUndefined();
    update({ ...actual!, leadModel: model, status: "running" });
    await until("the machine to confirm the actual model", () => view(hub, r).leadRunning?.model === model);
    const beforeFailure = events(hub).head();
    update({ ...actual!, leadModel: model, status: "failed", latestRun: { id: "turn", ordinal: 1, status: "failed", failure: { class: "invalid_request", message: "model unavailable", retries: 0 } } });
    await until("a provider rejection after Init", () => view(hub, r).leadSwitchError?.includes("model unavailable"));
    expect(view(hub, r).leadRunning).toBeUndefined();
    const refreshed = events(hub).page(beforeFailure, ["ai_picks.changed"]).events;
    expect(refreshed).toContainEqual(expect.objectContaining({ machineId, projectId }));
  } finally {
    writeQueue(hub).stop();
    hub.shutdown.abort();
    ex.detach(machineId);
    t.done();
  }
}, 30_000);

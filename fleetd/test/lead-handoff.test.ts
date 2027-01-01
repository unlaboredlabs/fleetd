// An isolated hub wired to a real node session service. Only the provider is a stand-in. Exercise the same
// permission wait, queued send, superseding stop and ahead start the linked-machine path uses.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { approvals } from "../src/hub/approvals/index.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { mirror, send } from "../src/hub/chat/flow.ts";
import { chat } from "../src/hub/chat/index.ts";
import { ownLine } from "../src/hub/chat/resend.ts";
import { sendRunId } from "../src/hub/executor/ids.ts";
import { executors } from "../src/hub/executor/index.ts";
import { bindInput, chatInput, runInput } from "../src/hub/leads/inputs.ts";
import { leads } from "../src/hub/leads/index.ts";
import { start } from "../src/hub/leads/loops.ts";
import { link } from "../src/hub/link/server.ts";
import { switches } from "../src/hub/projects/models.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { leadProfileOf, picks, view } from "../src/hub/projects/picks.ts";
import { writeQueue } from "../src/hub/queue/index.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { SessionService } from "../src/node/sessions/index.ts";
import type { SessionOutput, SessionSummary } from "../src/shared/sessions.ts";
import { CAP_CONFIRM_START, CAP_LAUNCH_AHEAD, CAP_PROFILE_NAMES } from "../src/shared/node_link.ts";
import { caller, testHub } from "./hub-helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./node/session-kit.ts";

const r = { machineId: "devbox", projectId: "shop" };
const owner = caller("admin", true, { personId: "p_ada", name: "Ada" });

/** A hub linked to a real node, whose lead session `previous` runs on Neon and was asked `prompt`. */
async function linkedLead(prompt: string, runtimeMode: string) {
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
  const done = async () => {
    if (prior === undefined) delete process.env.FLEETD_AGY_BIN;
    else process.env.FLEETD_AGY_BIN = prior;
    writeQueue(hub).stop();
    hub.shutdown.abort();
    ex.detach(r.machineId);
    await node.stopAll();
    t.done();
  };
  const { call, ok } = hubCalls(() => node);
  const { machineId, projectId } = r;
  const old = "previous";
  const model = "gemini-4-neon";
  const next = "gemini-4-carbon";
  const at = new Date(t.clock.now()).toISOString();
  /** Links the node to the hub, the session being its bot's lead there. `answers` false keeps an answer back. */
  const attach = async (answers: (op: string) => boolean = () => true) => {
    node.attach((f) => {
      if (f.t === "machine_event" || f.t === "thread_event") ex.handleFrame(machineId, f as Parameters<typeof ex.handleFrame>[1]);
    });
    ex.attach(machineId, {
      linkId: 1,
      send: (f) => void node.handle(f).then((out) => answers(f.call.op) && ex.handleFrame(machineId, { t: "session_reply", ...out })),
    });
    await ex.awaitLive(machineId);
    await until("the old session in the hub", () => ex.tracked({ machineId, threadId: old })?.summary);
    const area = leads(hub);
    area.records.leadPut({ projectRef: r, threadId: old, startedAt: at, sessionGeneration: 4 });
    area.records.leadProfilePut(r, old, "google", JSON.stringify({ model, effort: "high", fast: false }));
    picks(hub).set(r, "leads", { model, reasoning: "high" });
    start(hub);
    switches(hub).set(next, true);
    return area;
  };
  const tools = new Registry();
  registerAll(tools);
  const pick = () => tools.call(hub, owner, "ai_picks_set", { ...r, part: "leads", pick: { model: next, reasoning: "high" } });
  try {
    await ok("project_upsert", { projectId, title: "Shop", workspaceRoot: repo });
    hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_ada', 'Ada', 'owner', 0)");
    store(hub).machineUpsert({ machineId, name: machineId, nodeVersion: "1", status: "online", lastSeenAt: at });
    (link(hub) as unknown as { capabilities: Map<string, Set<string>> }).capabilities.set(machineId, new Set([CAP_PROFILE_NAMES, CAP_LAUNCH_AHEAD, CAP_CONFIRM_START]));
    await ok("launch", { sessionId: old, projectId, role: "lead", profile: "google", model, effort: "high", runtimeMode, workspace: { type: "root" }, prompt, runId: "first" });
  } catch (error) {
    await done();
    throw error;
  }
  /** How far the hub was told the newest turn of a session is: the computer tells only what it has stored. */
  const turn = (threadId: string) => {
    const told = ex.tracked({ machineId, threadId });
    if (told?.summary.lastError) throw new Error(told.summary.lastError.message);
    return told?.runId ? told.summary.status : undefined;
  };
  return { t, hub, ex, node, call, attach, turn, pick, done, old, model, next, at, log, bin };
}

test("an idle lead's switch waits for nothing the old session still does, and the chat goes on with all it held", async () => {
  const { hub, node, attach, turn, pick, done, old, next } = await linkedLead("hello there", "full-access");
  try {
    await until("the old lead's turn", () => node.store.runs(old).find((run) => run.status === "completed"));
    // The computer never says the old session stopped.
    const area = await attach((op) => op !== "stop");
    chat(hub).add(r, { author: "human", text: "is the shop open?" });
    chat(hub).add(r, { author: "lead", text: "It opens at nine." });
    await pick();
    await until("the new model in the row", () => view(hub, r).leadRunning?.model === next);
    const { threadId } = area.get(r)!;
    expect(threadId).not.toBe(old);
    expect(area.switchError(r)).toBeUndefined();
    await until("the old session's end", () => node.store.session(old)?.local.pid === undefined);
    expect(node.store.session(old)?.local.superseded).toBe(true);
    // The switch itself ran no turn; the next message is the new lead's first.
    expect(node.store.runs(threadId)).toEqual([]);
    await send(hub, owner, { projectRef: r, clientRequestId: "next", text: "and on Sunday?" });
    await until("the next reply in the hub", () => turn(threadId) === "completed");
    await mirror(hub, r, { machineId: r.machineId, threadId });
    expect(node.store.runs(threadId)).toHaveLength(1);
    expect(node.store.runs(old).map((run) => run.status)).toEqual(["completed"]);
    // The first "hello" is the old lead's finished reply, which the chat didn't have yet; the second the new lead's.
    expect(chat(hub).page(r, undefined, undefined, 50).messages.map((m) => m.text)).toEqual(["is the shop open?", "It opens at nine.", "hello", "and on Sunday?", "hello"]);
  } finally {
    await done();
  }
}, 30_000);

test("a new lead whose program can't start never replaces the old one, says so, and the next try goes through", async () => {
  const { t, hub, node, attach, pick, done, old, model, next, bin } = await linkedLead("hello there", "full-access");
  try {
    await until("the old lead's turn", () => node.store.runs(old).find((run) => run.status === "completed"));
    const area = await attach();
    const works = readFileSync(bin, "utf8");
    writeFileSync(bin, "#!/missing-interpreter\n");
    await pick();
    await until("the failed switch", () => area.switchError(r));
    t.clock.ms += 10 * 60_000;
    expect(view(hub, r).leadRunning).toBeUndefined();
    // Plain words: no path, system error or working directory.
    expect(area.switchError(r)).toMatch(/^devbox couldn't start the new lead: the program that runs this model didn't start\. The lead is still on .+ and its chat is kept; new messages wait for the switch\. Check the computer and account, then select the model again\.$/);
    expect(area.get(r)?.threadId).toBe(old);
    expect(node.store.session(old)?.local.superseded).toBeUndefined();
    expect(node.store.session(old)?.summary.model).toBe(model);
    writeFileSync(bin, works);
    await pick();
    await until("the new model in the row", () => view(hub, r).leadRunning?.model === next);
    expect(area.switchError(r)).toBeUndefined();
    await until("the old session's end", () => node.store.session(old)?.local.superseded);
  } finally {
    await done();
  }
}, 30_000);

test("a new lead whose program isn't up in time never replaces the old one, and is shut down when it comes up late", async () => {
  const { hub, node, attach, pick, done, old, bin } = await linkedLead("hello there", "full-access");
  const sleep = Bun.sleep;
  try {
    await until("the old lead's turn", () => node.store.runs(old).find((run) => run.status === "completed"));
    const area = await attach();
    // The launch's limit passes at once, before any process can start.
    Bun.sleep = ((ms: number) => (ms === 110_000 ? Promise.resolve() : sleep(ms))) as typeof Bun.sleep;
    await pick();
    await until("the failed switch", () => area.switchError(r));
    expect(area.switchError(r)).toContain("is still being set up. The lead is still on");
    expect(area.switchError(r)).toContain("Select the model again in a few minutes.");
    expect(view(hub, r).leadRunning).toBeUndefined();
    expect(area.get(r)?.threadId).toBe(old);
    expect(node.store.session(old)?.local.superseded).toBeUndefined();
    const late = node.store.session((await node.store.sessionIds()).find((id) => id !== old)!)!;
    expect(late.local.superseded).toBe(true);
    await sleep(500);
    expect(node.store.session(late.summary.sessionId)?.local.pid).toBeUndefined();
  } finally {
    Bun.sleep = sleep;
    await done();
  }
}, 30_000);

test("a computer whose fleetd can't confirm a start keeps its lead, mid-turn, and switches once it is updated", async () => {
  const { hub, node, attach, pick, done, old, next } = await linkedLead("cmd echo first", "approval-required");
  try {
    await until("a permission prompt", () => node.store.session(old)?.summary.pendingPermission);
    const area = await attach();
    const caps = (link(hub) as unknown as { capabilities: Map<string, Set<string>> }).capabilities.get(r.machineId)!;
    caps.delete(CAP_CONFIRM_START);
    await pick();
    await until("the refused switch", () => area.switchError(r));
    expect(area.switchError(r)).toContain("Update fleetd on devbox; the switch then goes through by itself.");
    expect(await node.store.sessionIds()).toHaveLength(1);
    expect(node.store.runs(old).map((run) => run.status)).toEqual(["waiting"]);
    // What its link does once it is back, updated.
    caps.add(CAP_CONFIRM_START);
    await area.switchIfDue(r);
    expect(view(hub, r).leadRunning?.model).toBe(next);
  } finally {
    await done();
  }
}, 30_000);

test("saving a lead pick takes over an actual blocked session and its queued message once", async () => {
  const { t, hub, ex, node, call, attach, turn, pick, done, old, model, next, at, log } = await linkedLead("cmd echo first", "approval-required");
  try {
    const { machineId } = r;
    const permission = await until("a permission prompt", () => node.store.session(old)?.summary.pendingPermission);
    const area = await attach();
    await until("the permission in the hub", () => ex.tracked({ machineId, threadId: old })?.pending);
    const card = approvals(hub).create({ projectRef: r, kind: "approval", text: "Run the example", at, atMs: t.clock.now(), permission: { ...permission, threadId: old } });
    const lateAnswers: ReturnType<typeof call>[] = [];
    const retire = node.handle.bind(node);
    node.handle = (frame) => {
      const stopped = retire(frame);
      if (frame.call.op === "stop" && frame.call.sessionId === old) {
        // The old process was told to stop but has not exited yet.
        lateAnswers.push(call("answer", { sessionId: old, requestId: permission.requestId, decision: { behavior: "allow" } }));
      }
      return stopped;
    };
    expect(view(hub, r).leadRunning?.model).toBe(model);
    chat(hub).add(r, { author: "human", text: "check the example" });
    const input = { projectRef: r, clientRequestId: "second", text: "also check the docs" };
    await send(hub, owner, input);
    expect(node.store.runs(old).map((run) => run.status)).toContain("queued");
    const saved = await pick();
    expect(saved).toMatchObject({ output: { leadRestarting: true } });
    expect(approvals(hub).get(card.requestId)).toMatchObject({ state: "denied", answeredBy: "hub" });
    await until("the replacement session", () => {
      const error = area.switchError(r);
      if (error) throw new Error(error);
      return area.get(r)?.sessionGeneration === 5;
    });
    const threadId = area.get(r)!.threadId;
    await until("the old session's stop", () => node.store.session(old)?.local.superseded);
    // One stop ends its turns, the other retires it. An answer that comes after either starts nothing there.
    expect(lateAnswers).toHaveLength(2);
    expect((await lateAnswers[1])?.result).toMatchObject({ err: { code: "not_found" } });
    expect(node.store.runs(old).map((run) => run.status)).toEqual(["interrupted", "interrupted"]);
    expect(node.store.session(old)?.summary.pendingPermission).toBeUndefined();
    await until("the reply in the hub", () => turn(threadId) === "completed");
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
    await done();
  }
}, 30_000);

test("a switch made while the old lead's reply isn't stored yet waits for it, and the reply is in the chat once", async () => {
  const { t, node, hub, call, attach, turn, pick, done, old, next, log } = await linkedLead("cmd echo first", "approval-required");
  // Another program holds the database: nothing the computer does can be stored.
  const other = new Database(join(t.home, "node/sessions.sqlite"));
  try {
    const { requestId } = await until("a permission prompt", () => node.store.session(old)?.summary.pendingPermission);
    const area = await attach();
    await until("the prompt in the hub", () => turn(old) === "waiting");
    other.run("PRAGMA busy_timeout = 5000");
    other.run("BEGIN IMMEDIATE");
    const answered = call("answer", { sessionId: old, requestId, decision: { behavior: "allow" } });
    await until("the turn's end on the computer", () => node.store.runs(old)[0]?.status === "completed");
    await pick();
    await mirror(hub, r, { machineId: r.machineId, threadId: old });
    expect([turn(old), chat(hub).page(r, undefined, undefined, 50).messages]).toEqual(["waiting", []]);
    expect(view(hub, r).leadRunning?.model).not.toBe(next);
    other.run("ROLLBACK");
    expect((await answered)?.result).toHaveProperty("ok");
    await until("the new model in the row", () => {
      const error = area.switchError(r);
      if (error) throw new Error(error);
      return view(hub, r).leadRunning?.model === next;
    });
    expect(chat(hub).page(r, undefined, undefined, 50).messages.map((m) => m.text)).toEqual(["allow"]);
    expect(node.store.runs(old).map((run) => run.status)).toEqual(["completed"]);
    expect(readFileSync(log, "utf8").split("cmd echo first")).toHaveLength(2);
  } finally {
    other.close();
    await done();
  }
}, 30_000);

for (const how of ["changes model", "is started again"]) {
  test(`a lead that ${how} while a person's request waits for its own turn gets that request once, as theirs`, async () => {
    const { hub, node, attach, pick, done, old, log } = await linkedLead("cmd echo first", "approval-required");
    try {
      const { machineId } = r;
      const thread = { machineId, threadId: old };
      await until("a permission prompt", () => node.store.session(old)?.summary.pendingPermission);
      const area = await attach();
      const { message } = chat(hub).add(r, { author: "human", text: "email the invoice", person: { personId: "p_ada", name: "Ada" } });
      chat(hub).add(r, { author: "lead", text: "On it." });
      const request = `chat:${message.messageId}:again:own`;
      bindInput(hub, r, thread, sendRunId(thread, request), chatInput(message));
      writeQueue(hub).firstTurn(thread, ownLine([message]), request);
      await until("the request on the computer", () => node.store.runs(old).some((run) => run.id === sendRunId(thread, request)));
      await (how === "changes model" ? pick() : area.switchSoon(r));
      await until("the new session", () => area.get(r)!.threadId !== old);
      const next = { machineId, threadId: area.get(r)!.threadId };
      const again = sendRunId(next, `${request}:2`);
      await until("its own turn's end", () => node.store.runs(next.threadId).find((run) => run.id === again)?.status === "completed");
      expect(runInput(hub, r, next, again)).toEqual(chatInput(message));
      expect(node.store.runs(old).map((run) => run.status)).toEqual(["interrupted", "interrupted"]);
      expect(hub.db.all("SELECT * FROM queued_writes")).toEqual([]);
      const prompts = readFileSync(log, "utf8").split("\n").filter((line) => line.includes('"method":"session/prompt"'));
      expect(prompts.filter((line) => line.includes("This turn is Ada's own"))).toHaveLength(1);
    } finally {
      await done();
    }
  }, 30_000);
}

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
    (link(hub) as unknown as { capabilities: Map<string, Set<string>> }).capabilities.set(machineId, new Set([CAP_PROFILE_NAMES, CAP_LAUNCH_AHEAD, CAP_CONFIRM_START]));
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
    // The accepted model shows at once; an idle bot's new lead runs no turn of its own.
    await until("the replacement", () => view(hub, r).leadRunning?.model === model);
    expect(requested).toEqual([model, model]);
    expect(area.get(r)?.threadId).toBe(actual!.sessionId);
    expect(sent).toEqual([]);
    await send(hub, owner, { projectRef: r, clientRequestId: "next", text: "hello" });
    await until("the next turn", () => sent.length === 1);
    expect(sent).toEqual([actual!.sessionId]);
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

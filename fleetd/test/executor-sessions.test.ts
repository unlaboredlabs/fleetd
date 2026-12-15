// The executor's session calls against a fake node (crates/fleetd/src/hub/executor/fake_node_tests.rs's
// launch_send_interrupt_and_a_permission_answer test): a launch, its retry, a send, a prompt, an interrupt.
import { expect, test } from "bun:test";
import { executors, type HubToNodeSession } from "../src/hub/executor/index.ts";
import { answer, found, interrupt, latestRun, launch, send, startedRun, withdraw } from "../src/hub/executor/sessions.ts";
import { link } from "../src/hub/link/index.ts";
import { mcpServers } from "../src/hub/mcp_servers/index.ts";
import { setArchived } from "../src/hub/project_lead/store.ts";
import { attach } from "../src/hub/repos/store.ts";
import { CAP_CODEX, CAP_EXACT_MODEL, CAP_EXACT_REVIEW, CAP_USAGE_TAGS } from "../src/shared/node_link.ts";
import { ProjectSettingsStore } from "../src/hub/projects/settings.ts";
import { hubTaskPorts } from "../src/hub/tasks/ports.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { SessionLaunch, SessionOutput, SessionSummary } from "../src/shared/sessions.ts";
import { AT, kit, project } from "./work-kit.ts";

const settle = () => Bun.sleep(5);

async function node() {
  const k = kit();
  store(k.hub).machineUpsert({ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT });
  const ex = executors(k.hub);
  const calls: HubToNodeSession[] = [];
  ex.attach("devbox", { linkId: 1, send: (f) => void calls.push(f) });
  const reply = (frame: HubToNodeSession, ok: SessionOutput) => ex.handleFrame("devbox", { t: "session_reply", id: frame.id, result: { ok } });
  const fail = (frame: HubToNodeSession, code: "not_found", message: string) =>
    ex.handleFrame("devbox", { t: "session_reply", id: frame.id, result: { err: { code, message } } });
  await settle();
  reply(calls.shift()!, { kind: "done" });
  await ex.awaitLive("devbox");
  ex.handleFrame("devbox", { t: "machine_event", seq: 1, at: AT, event: { type: "snapshot", projects: [{ projectId: "p1", title: "P1", workspaceRoot: "/w", updatedAt: AT }], sessions: [] } });
  await settle();
  // The runner is known, so a launch doesn't ask the node about it first.
  ex.rememberRunner("devbox", { runner: "claude", supported: ">=2", versionOk: true, login: "logged_in" });
  /** The next call, skipping the follows active sessions bring. */
  const next = async () => {
    for (let i = 0; i < 50; i++) {
      const at = calls.findIndex((c) => c.call.op !== "follow");
      if (at >= 0) return calls.splice(at, 1)[0]!;
      await settle();
    }
    throw new Error("no call came");
  };
  return { ...k, ex, calls, reply, fail, next };
}

const summary = (id: string, extra: Partial<SessionSummary> = {}): SessionSummary => ({
  sessionId: id,
  projectId: "p1",
  title: "say OK",
  status: "idle",
  model: "claude-haiku-5-5",
  effort: "low",
  runtimeMode: "approval-required",
  createdAt: AT,
  updatedAt: AT,
  ...extra,
});

const input = (req: string) => ({ projectId: "p1", prompt: "reply with the word OK", profile: "medium", runtimeMode: "approval-required" as const, clientRequestId: req });

test("usage tags follow the opting-in bot, not the checkout, and require node support", async () => {
  const { hub, calls, reply, next } = await node();
  const projectRef = { machineId: "devbox", projectId: "parent" };
  const settings = new ProjectSettingsStore(hub.db.conn);
  const name = "CLIPROXY_USAGE_TAGS";
  settings.envApply(projectRef, [{ name, value: "1", bytes: 1 }], [], AT);
  await expect(launch(hub, "devbox", input("old"), { projectRef })).rejects.toThrow("cannot tag model usage");
  expect(calls.some(frame => frame.call.op === "launch")).toBe(false);
  link(hub).can = (_machine, cap) => cap === CAP_USAGE_TAGS || cap === CAP_EXACT_REVIEW;
  const tagged = async (id: string, options: Parameters<typeof launch>[3]) => {
    const pending = launch(hub, "devbox", input(id), options);
    const frame = await next();
    const call = frame.call as SessionLaunch;
    reply(frame, { kind: "launched", summary: summary(call.sessionId, { model: call.model!, effort: call.effort! }) });
    await pending;
    return call.usageBotId;
  };
  expect(await tagged("lead", { projectRef, role: "lead" })).toBe("parent");
  expect(await tagged("write", { projectRef, role: "worker", mcpRole: "writer" })).toBe("parent");
  for (const desktopStart of [undefined, "start"]) {
    expect(await tagged(desktopStart ?? "review", { projectRef, role: "worker", mcpRole: "reviewer", exactReview: true, desktopStart })).toBe("parent");
  }
  expect(await tagged("other", { role: "worker" })).toBeUndefined();
  settings.envApply(projectRef, [{ name, value: "0", bytes: 1 }], [], AT);
  expect(await tagged("off", { projectRef, role: "lead" })).toBeUndefined();
});

test("an attached checkout keeps its writer tools whether or not its owner tags usage", async () => {
  const { hub, reply, next } = await node();
  const owner = { machineId: "devbox", projectId: "parent" };
  const checkout = { machineId: "devbox", projectId: "web" };
  project(hub, owner);
  project(hub, checkout);
  setArchived(hub.db.conn, checkout, 1);
  const repo = attach(hub.db.conn, owner, "web", checkout);
  mcpServers(hub).put({
    scope: { kind: "project", ...checkout }, name: "crm", enabled: true, roles: { lead: true, writers: true, reviewers: true },
    transport: { type: "stdio", command: "crm-mcp" }, updatedAt: AT,
  });
  link(hub).can = (_machine, cap) => cap === CAP_USAGE_TAGS;
  for (const tagged of [false, true]) {
    if (tagged) new ProjectSettingsStore(hub.db.conn).envApply(owner, [{ name: "CLIPROXY_USAGE_TAGS", value: "1", bytes: 1 }], [], AT);
    const pending = hubTaskPorts(hub).launch("devbox", {
      projectRef: owner, projectId: checkout.projectId, repoId: repo.repoId, kind: "write", profile: "high", title: "check", prompt: "go",
      clientRequestId: `writer-${tagged}`, worktree: { branch: "feat", baseRef: "main" },
    });
    const frame = await next();
    const call = frame.call as SessionLaunch;
    reply(frame, { kind: "launched", summary: summary(call.sessionId, { projectId: checkout.projectId }) });
    await pending;
    expect(call.mcp?.servers?.map(server => server.name)).toContain("crm");
    expect(call.usageBotId).toBe(tagged ? owner.projectId : undefined);
  }
});

test("launch, send, a permission prompt and an interrupt go out as session calls", async () => {
  const { hub, ex, reply, fail, next } = await node();
  found.toolRules = async () => ({ allow: ["Bash(npm test:*)"], deny: ["WebFetch"] });
  const launched = launch(hub, "devbox", input("req-1"));
  const call = await next();
  const l = call.call as { op: "launch" } & SessionLaunch;
  const medium = profiles(hub).byName("medium")!;
  expect([l.op, l.profile, l.model, l.effort, l.fast]).toEqual(["launch", "medium", medium.model, medium.effort, undefined]);
  expect(l.helperModel).toBe(medium.model);
  expect([l.prompt, l.title, l.workspace, l.runtimeMode]).toEqual(["reply with the word OK", "reply with the word OK", { type: "root" }, "approval-required"]);
  expect([l.allowedTools, l.disallowedTools]).toEqual([["Bash(npm test:*)"], ["WebFetch"]]);
  reply(call, { kind: "launched", summary: summary(l.sessionId) });
  expect((await launched).threadId).toBe(l.sessionId);
  // A retry lands on the same session and run.
  const again = launch(hub, "devbox", input("req-1"));
  const retry = await next();
  expect([(retry.call as SessionLaunch).sessionId, (retry.call as SessionLaunch).runId]).toEqual([l.sessionId, l.runId]);
  reply(retry, { kind: "launched", summary: summary(l.sessionId) });
  await again;
  delete found.toolRules;

  // The run starts.
  const r = { machineId: "devbox", threadId: l.sessionId };
  ex.handleFrame("devbox", {
    t: "machine_event",
    seq: 2,
    at: AT,
    event: { type: "session_updated", ...summary(l.sessionId, { status: "running", activeRunId: l.runId, latestRun: { id: l.runId, status: "running", ordinal: 1 } }) },
  });
  await settle();
  expect(events(hub).page(0).events.map((e) => e.type)).toEqual(["thread.started"]);
  expect(latestRun(hub, r)).toEqual({ runId: l.runId, running: true });
  expect(startedRun(hub, r)).toBe(l.runId);

  // A send while the run is active waits behind it; it carries the project's MCP servers once.
  const sent = send(hub, r, "and then?", "req-2");
  const s = await next();
  expect(s.call).toMatchObject({ op: "send", sessionId: l.sessionId, text: "and then?" });
  const nextRun = (s.call as { runId: string }).runId;
  reply(s, { kind: "sent", runId: nextRun, queued: true });
  expect(await sent).toEqual({ runId: nextRun, queued: true });

  // A permission prompt, its answer, and an interrupt that names the active run.
  const answered = answer(hub, r, "q1", { behavior: "allow" });
  const a = await next();
  expect(a.call).toEqual({ op: "answer", sessionId: l.sessionId, requestId: "q1", decision: { behavior: "allow" } });
  reply(a, { kind: "done" });
  await answered;
  const interrupted = interrupt(hub, r);
  const i = await next();
  expect(i.call).toEqual({ op: "interrupt", sessionId: l.sessionId, runId: l.runId, reason: "interrupted through fleetd" });
  reply(i, { kind: "done" });
  await interrupted;
  const withdrawn = withdraw(hub, r, nextRun);
  const w = await next();
  reply(w, { kind: "withdrawn", cancelled: true });
  expect(await withdrawn).toBe(true);

  // A send to a session the node doesn't know is an unknown thread.
  const unknown = send(hub, { machineId: "devbox", threadId: "nope" }, "hi", "req-4");
  fail(await next(), "not_found", "no session nope");
  await expect(unknown).rejects.toThrow("thread nope is not known on machine devbox");
});

test("a logged-out runner refuses a launch; an archived bot's lead takes no turn", async () => {
  const { hub, ex } = await node();
  ex.rememberRunner("devbox", { runner: "claude", supported: ">=2", versionOk: true, login: "logged_out" });
  await expect(launch(hub, "devbox", input("req-9"))).rejects.toThrow("Claude Code is not logged in on this machine");
  // The lead of p1, whose directory another project holds as a repo.
  hub.db.conn.run("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES ('devbox', 'p1', 'lead-1', 'x', 1)");
  hub.db.conn.run("INSERT INTO repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id) VALUES ('devbox', 'big', 'p1', 'devbox', 'p1')");
  await expect(send(hub, { machineId: "devbox", threadId: "lead-1" }, "hi", "req-5")).rejects.toThrow("This bot is archived: its directory is repo p1 of bot big.");
});

test("helperModel follows the session's own Claude model, never the hidden default profile row", async () => {
  const { hub, reply, next } = await node();
  // A migrated workspace whose hidden default profile row still holds another company's model.
  hub.db.conn.run("UPDATE profiles SET model = 'gemini-4-neon' WHERE is_default = 1");
  profiles(hub).create({ name: "sonnet-low", model: "claude-sonnet-5-5", effort: "low", default: false }, AT);

  // A session on Sonnet gets Sonnet for background calls, not the hidden default row's Gemini.
  const sonnetLaunch = launch(hub, "devbox", { projectId: "p1", prompt: "hi", profile: "sonnet-low", runtimeMode: "full-access", clientRequestId: "req-sonnet" });
  const sonnetCall = await next();
  const sonnet = sonnetCall.call as { op: "launch" } & SessionLaunch;
  expect([sonnet.model, sonnet.helperModel]).toEqual(["claude-sonnet-5-5", "claude-sonnet-5-5"]);
  reply(sonnetCall, { kind: "launched", summary: summary(sonnet.sessionId) });
  await sonnetLaunch;

  // An explicit model override updates helperModel to that Claude model too.
  const overrideLaunch = launch(hub, "devbox", { projectId: "p1", prompt: "hi", profile: "sonnet-low", runtimeMode: "full-access", clientRequestId: "req-override" }, { model: ["claude-haiku-5-5", "low"] });
  const overrideCall = await next();
  const over = overrideCall.call as { op: "launch" } & SessionLaunch;
  expect([over.model, over.helperModel]).toEqual(["claude-haiku-5-5", "claude-haiku-5-5"]);
  reply(overrideCall, { kind: "launched", summary: summary(over.sessionId) });
  await overrideLaunch;

  // A non-Claude model never sets helperModel.
  const geminiLaunch = launch(hub, "devbox", { projectId: "p1", prompt: "hi", profile: "sonnet-low", runtimeMode: "full-access", clientRequestId: "req-gemini" }, { model: ["gemini-4-neon", "high"] });
  const geminiCall = await next();
  const gem = geminiCall.call as { op: "launch" } & SessionLaunch;
  expect([gem.model, gem.helperModel]).toEqual(["gemini-4-neon", undefined]);
  reply(geminiCall, { kind: "launched", summary: summary(gem.sessionId) });
  await geminiLaunch;
});



test("a node whose release lacks Codex: the tasks port names the update the executor's refusal needs, for a launch and its thread", async () => {
  const { hub, calls } = await node();
  profiles(hub).create({ name: "astra-high", model: "gpt-6.3-astra", effort: "high", default: false }, AT);
  const ports = hubTaskPorts(hub);
  const thread = { machineId: "devbox", threadId: "th-astra" };
  store(hub).threadUpsert({
    thread: { machineId: "devbox", projectId: "p1", threadId: thread.threadId, title: "t", status: "idle", headline: "", latestMessageTail: "", stale: false, asOf: AT, lastProgressAt: AT, model: "gpt-6.3-astra" } as never,
  });
  // An earlier release, linked: the same answer from the port and the launch, and nothing reaches the node.
  link(hub).lacks = (_m, cap) => cap === CAP_CODEX;
  expect(ports.missingRuntime?.("devbox", "astra-high")).toBe("Codex");
  expect(ports.missingRuntime?.("devbox", "medium")).toBeUndefined();
  // A thread goes on on its own model, whatever its profile now says.
  expect(ports.missingRuntime?.("devbox", "medium", thread)).toBe("Codex");
  await expect(launch(hub, "devbox", { ...input("old-release"), profile: "astra-high" })).rejects.toThrow("needs a fleetd update to run OpenAI models on Codex");
  await expect(send(hub, thread, "go on", "old-release-send")).rejects.toThrow("needs a fleetd update to run OpenAI models on Codex");
  expect(calls.some((c) => c.call.op === "launch" || c.call.op === "send")).toBe(false);
  // Updated, or not linked to say: no wait.
  link(hub).lacks = () => false;
  expect(ports.missingRuntime?.("devbox", "astra-high", thread)).toBeUndefined();
});

test("chip-bound launches need a capable node that confirms the assigned model", async () => {
  const { hub, calls, reply, next } = await node();
  const { model, effort } = profiles(hub).byName("medium")!;
  const chip = { model, effort };
  await expect(launch(hub, "devbox", input("old-node"), { chip })).rejects.toThrow("cannot guarantee");
  expect(calls.some(frame => frame.call.op === "launch")).toBe(false);
  link(hub).can = (_machine, cap) => cap === CAP_EXACT_MODEL;
  const attempt = launch(hub, "devbox", input("wrong-model"), { chip });
  const call = await next();
  expect(call.call).toMatchObject({ op: "launch", exactModel: true, model, effort });
  reply(call, { kind: "launched", summary: summary((call.call as SessionLaunch).sessionId, { model: "other", effort }) });
  await expect(attempt).rejects.toThrow("did not confirm");
});

test("assigned reviews require a capable node and confirmation of the exact tuple", async () => {
  const { hub, calls, reply, next } = await node();
  const options = { exactReview: true as const, model: ["claude-opus-5-5", "high"] as [string, "high"] };
  await expect(launch(hub, "devbox", input("old-node"), options)).rejects.toThrow("cannot guarantee");
  expect(calls.some(c => c.call.op === "launch")).toBe(false);
  link(hub).can = (_machine, cap) => cap === CAP_EXACT_REVIEW;
  const attempt = launch(hub, "devbox", input("wrong-level"), options);
  const call = await next();
  expect(call.call).toMatchObject({ op: "launch", exactReview: true, model: options.model[0], effort: "high" });
  reply(call, { kind: "launched", summary: summary((call.call as SessionLaunch).sessionId, { model: options.model[0], effort: "low" }) });
  await expect(attempt).rejects.toThrow("did not confirm");
});


test("a node relinked to a release without Codex while a launch is prepared: refused before the launch goes out", async () => {
  const { hub, calls } = await node();
  profiles(hub).create({ name: "astra-high", model: "gpt-6.3-astra", effort: "high", default: false }, AT);
  const original = found.beforeLaunch;
  let rolledBack = false;
  try {
    link(hub).can = (_m, cap) => cap === CAP_EXACT_REVIEW;
    link(hub).lacks = (_m, cap) => rolledBack && cap === CAP_CODEX;
    found.beforeLaunch = async () => { rolledBack = true; };
    await expect(launch(hub, "devbox", { ...input("rolled-back"), profile: "astra-high" }, {
      exactReview: true, model: ["gpt-6.3-astra", "high"],
    })).rejects.toThrow("needs a fleetd update to run OpenAI models on Codex");
    expect(calls.some(c => c.call.op === "launch")).toBe(false);
  } finally { found.beforeLaunch = original; }
});

test("a review node disconnecting before launch remains a retryable transport failure", async () => {
  const { hub, ex, calls } = await node();
  const original = found.beforeLaunch;
  try {
    link(hub).can = m => ex.isConnected(m);
    found.beforeLaunch = async () => { ex.detach("devbox"); };
    await expect(launch(hub, "devbox", input("disconnected"), {
      exactReview: true, model: ["claude-opus-5-5", "high"],
    })).rejects.toMatchObject({ kind: "not_connected" });
    expect(calls.some(c => c.call.op === "launch")).toBe(false);
  } finally { found.beforeLaunch = original; }
});

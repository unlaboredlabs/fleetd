// The executor's session calls against a fake node (crates/fleetd/src/hub/executor/fake_node_tests.rs's
// launch_send_interrupt_and_a_permission_answer test): a launch, its retry, a send, a prompt, an interrupt.
import { expect, test } from "bun:test";
import { executors, type HubToNodeSession } from "../src/hub/executor/index.ts";
import { found, launch, send } from "../src/hub/executor/sessions.ts";
import { link } from "../src/hub/link/index.ts";
import { mcpServers } from "../src/hub/mcp_servers/index.ts";
import { setApprovals } from "../src/hub/project_lead/checker.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import type { McpServer, Task } from "../src/shared/contracts.ts";
import { CAP_EXACT_REVIEW, CAP_USAGE_TAGS } from "../src/shared/node_link.ts";
import { ProjectSettingsStore } from "../src/hub/projects/settings.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { SessionLaunch, SessionOutput, SessionSummary } from "../src/shared/sessions.ts";
import { AT, kit } from "./work-kit.ts";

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

test("a logged-out runner refuses a launch; an archived bot's lead takes no turn", async () => {
  const { hub, ex } = await node();
  ex.rememberRunner("devbox", { runner: "claude", supported: ">=2", versionOk: true, login: "logged_out" });
  await expect(launch(hub, "devbox", input("req-9"))).rejects.toThrow("Claude Code is not logged in on this machine");
  // The lead of p1, whose directory another project holds as a repo.
  hub.db.conn.run("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES ('devbox', 'p1', 'lead-1', 'x', 1)");
  hub.db.conn.run("INSERT INTO repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id) VALUES ('devbox', 'big', 'p1', 'devbox', 'p1')");
  await expect(send(hub, { machineId: "devbox", threadId: "lead-1" }, "hi", "req-5")).rejects.toThrow("This bot is archived: its directory is repo p1 of bot big.");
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

test("a lead's launch allows a custom connection whole only while its bot's Ask me before it acts is Never", async () => {
  const { hub, reply, next } = await node();
  const projectRef = { machineId: "devbox", projectId: "p1" };
  const scope = { kind: "project", ...projectRef } as const;
  const roles = { lead: true, writers: true, reviewers: true };
  // As the Custom MCP form saves one: with no `integration`.
  const crm = { name: "crm", scope, enabled: true, roles, transport: { type: "http", url: "https://crm.example/mcp" }, updatedAt: AT } as McpServer;
  const wiki = { name: "wiki", scope, enabled: true, roles, transport: { type: "stdio", command: "wiki-mcp" }, integration: { readTools: ["list_pages"] }, updatedAt: AT } as McpServer;
  let n = 0;
  /** The connections' rules a lead of the bot starts with, as its node gets them. */
  const allowed = async (role: "lead" | "assistant" | "worker" = "lead") => {
    const pending = launch(hub, "devbox", input(`rules-${++n}`), { projectRef, role });
    const frame = await next();
    const call = frame.call as SessionLaunch;
    reply(frame, { kind: "launched", summary: summary(call.sessionId) });
    await pending;
    return (call.allowedTools ?? []).filter((rule) => rule.startsWith("mcp__crm") || rule.startsWith("mcp__wiki"));
  };
  // A bot with no connection starts the same in every setting, and no setting is read for it.
  const read = hub.db.conn.query.bind(hub.db.conn);
  let settingReads = 0;
  hub.db.conn.query = ((sql: string) => {
    if (sql.includes("FROM project_approvals")) settingReads++;
    return read(sql);
  }) as typeof hub.db.conn.query;
  for (const mode of ["yolo", "ask", "checker"] as const) {
    setApprovals(hub.db.conn, projectRef, mode);
    expect([mode, await allowed()]).toEqual([mode, []]);
  }
  expect(settingReads).toBe(0);
  // One with its reads marked gets the same rules in every setting.
  mcpServers(hub).put(wiki);
  for (const mode of ["yolo", "ask", "checker"] as const) {
    setApprovals(hub.db.conn, projectRef, mode);
    expect([mode, await allowed()]).toEqual([mode, ["mcp__wiki__list_pages"]]);
  }
  mcpServers(hub).put(crm);
  // Never: the whole connection is allowed, so none of its calls waits on the workspace.
  setApprovals(hub.db.conn, projectRef, "yolo");
  expect(await allowed()).toEqual(["mcp__crm", "mcp__wiki__list_pages"]);
  expect(await allowed("assistant")).toEqual(["mcp__crm", "mcp__wiki__list_pages"]);
  // Every send and When unsure: no rule for it, so each of its calls reaches the approval step, which answers by its name.
  for (const mode of ["ask", "checker"] as const) {
    setApprovals(hub.db.conn, projectRef, mode);
    expect([mode, await allowed()]).toEqual([mode, ["mcp__wiki__list_pages"]]);
    expect([mode, await allowed("assistant")]).toEqual([mode, ["mcp__wiki__list_pages"]]);
  }
  // A bot whose setting was never saved is on When unsure.
  hub.db.conn.run("DELETE FROM project_approvals");
  expect(await allowed()).toEqual(["mcp__wiki__list_pages"]);
  // Back on Never, and a connection turned off, gets no rule either way.
  setApprovals(hub.db.conn, projectRef, "yolo");
  expect(await allowed()).toEqual(["mcp__crm", "mcp__wiki__list_pages"]);
  mcpServers(hub).put({ ...crm, enabled: false });
  expect(await allowed()).toEqual(["mcp__wiki__list_pages"]);
  // An agent's launch carries none of a lead's connection rules, as before.
  mcpServers(hub).put(crm);
  expect(await allowed("worker")).toEqual([]);
});

test("a lead of a bot on Every send or When unsure is launched naming every connection it has, Google's and those with marked reads included; on Never its launch is as before", async () => {
  const { hub, reply, next } = await node();
  const projectRef = { machineId: "devbox", projectId: "p1" };
  const scope = { kind: "project", ...projectRef } as const;
  const roles = { lead: true, writers: true, reviewers: true };
  const crm = { name: "crm", scope, enabled: true, roles, transport: { type: "http", url: "https://crm.example/mcp" }, updatedAt: AT } as McpServer;
  const wiki = { name: "wiki", scope, enabled: true, roles, transport: { type: "stdio", command: "wiki-mcp" }, integration: { readTools: ["list_pages"] }, updatedAt: AT } as McpServer;
  const google = { name: "google", scope, enabled: true, roles, transport: { type: "http", url: "https://google.example/mcp" }, provider: "composio", updatedAt: AT } as McpServer;
  let n = 0;
  /** A session's launch, as its node gets it, without what differs from one launch to the next. */
  const launched = async (role: "lead" | "assistant" | "worker" = "lead", onlyTools?: string[]) => {
    const pending = launch(hub, "devbox", input(`asking-${++n}`), { projectRef, role, ...(onlyTools ? { onlyTools } : {}) });
    const frame = await next();
    const { sessionId, runId: _run, clientRequestId: _, ...call } = frame.call as SessionLaunch & { clientRequestId?: string };
    reply(frame, { kind: "launched", summary: summary(sessionId) });
    await pending;
    return call;
  };
  const asking = [{ name: "crm" }, { name: "google", provider: "composio" }, { name: "wiki", integration: { readTools: ["list_pages"] } }];
  // With no connection nothing is named, in any setting.
  for (const mode of ["yolo", "ask", "checker"] as const) {
    setApprovals(hub.db.conn, projectRef, mode);
    expect([mode, "asking" in (await launched())]).toEqual([mode, false]);
  }
  for (const s of [crm, wiki, google]) mcpServers(hub).put(s);
  // Never: the launch says nothing of it, so the lead starts exactly as it did before.
  setApprovals(hub.db.conn, projectRef, "yolo");
  const never = await launched();
  expect("asking" in never).toBe(false);
  expect(never.allowedTools).toContain("mcp__crm");
  for (const mode of ["ask", "checker"] as const) {
    setApprovals(hub.db.conn, projectRef, mode);
    for (const role of ["lead", "assistant"] as const) {
      const call = await launched(role);
      expect([mode, role, call.asking]).toEqual([mode, role, asking]);
      // Nothing else of the launch differs from Never's but the custom connection allowed whole there.
      const { asking: _, ...rest } = call;
      expect([mode, role, { ...rest, allowedTools: undefined, role: undefined }]).toEqual([mode, role, { ...never, allowedTools: undefined, role: undefined }]);
      expect([mode, role, never.allowedTools?.filter((rule) => !call.allowedTools?.includes(rule))]).toEqual([mode, role, ["mcp__crm"]]);
    }
    // Only a lead: an agent's launch names none, nor does a session held to a list of tools.
    expect([mode, "asking" in (await launched("worker"))]).toEqual([mode, false]);
    expect([mode, "asking" in (await launched("lead", ["Read"]))]).toEqual([mode, false]);
  }
  // A bot whose setting was never saved is on When unsure; a connection turned off, or not the lead's, isn't named.
  hub.db.conn.run("DELETE FROM project_approvals");
  mcpServers(hub).put({ ...crm, enabled: false });
  mcpServers(hub).put({ ...wiki, roles: { lead: false, writers: true, reviewers: true } });
  expect((await launched()).asking).toEqual([{ name: "google", provider: "composio" }]);
  // Back on Never, as it was.
  for (const s of [crm, wiki]) mcpServers(hub).put(s);
  setApprovals(hub.db.conn, projectRef, "yolo");
  expect(await launched()).toEqual(never);
});

test("an agent in a repo added to its bot is told to leave a custom connection's sends to the lead by its bot's Ask me before it acts, not the added folder's", async () => {
  const { hub, reply, next } = await node();
  const bot = { machineId: "devbox", projectId: "p1" };
  // The folder of the added repo: a project of its own on the hub, one no person sets anything for.
  const checkout = { machineId: "devbox", projectId: "lib" };
  hub.db.conn.run("INSERT INTO repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id) VALUES ('devbox', 'p1', 'lib', 'devbox', 'lib')");
  const roles = { lead: true, writers: true, reviewers: true };
  mcpServers(hub).put({ name: "crm", scope: { kind: "project", ...bot }, enabled: true, roles, transport: { type: "http", url: "https://crm.example/mcp" }, updatedAt: AT } as McpServer);
  let n = 0;
  /** What a writer of the bot's task starts with in the added repo, as the tasks' launch asks for it (tasks/ports.ts). */
  const started = async () => {
    const pending = launch(hub, "devbox", { ...input(`lib-${++n}`), projectId: checkout.projectId, runtimeMode: "full-access" }, { usageProjectRef: bot, role: "worker", mcpRole: "writer" });
    const frame = await next();
    const call = frame.call as SessionLaunch;
    reply(frame, { kind: "launched", summary: summary(call.sessionId, { projectId: checkout.projectId }) });
    await pending;
    return call;
  };
  /** What the agent's next message carries, for its next start. */
  const told = async (sessionId: string) => {
    const pending = send(hub, { machineId: "devbox", threadId: sessionId }, "go on", `go-${++n}`);
    const frame = await next();
    reply(frame, { kind: "sent", runId: (frame.call as { runId: string }).runId, queued: false } as SessionOutput);
    await pending;
    return (frame.call as { mcp?: SessionLaunch["mcp"] }).mcp;
  };
  const task = (sessionId: string) =>
    TaskRecords.create(hub.db.conn, { taskId: "T1", projectRef: bot, workstreamId: "W1", title: "t", prompt: "t", kind: "write", state: "running", attempt: 1, createdAt: AT, threadRef: { machineId: "devbox", threadId: sessionId } } as Task);

  // The bot on Never, the added folder with no setting of its own (which alone would read as When unsure): the agent
  // starts as it did before agents left anything to the lead.
  setApprovals(hub.db.conn, bot, "yolo");
  const never = await started();
  expect(never.mcp?.servers?.map((s) => s.name)).toEqual(["crm"]);
  expect(Object.keys(never.mcp ?? {})).toEqual(["userServers", "servers"]);
  task(never.sessionId);
  // The person moves the bot to Always: the agent's next message brings it, for its next start.
  setApprovals(hub.db.conn, bot, "ask");
  expect((await told(never.sessionId))?.asking).toEqual(["crm"]);
  // And back to Never.
  setApprovals(hub.db.conn, bot, "yolo");
  expect(Object.keys((await told(never.sessionId)) ?? {})).toEqual(["userServers", "servers"]);

  // The bot on Every send and When unsure, the added folder an archived bot's that kept its own Never: the bot's holds.
  setApprovals(hub.db.conn, checkout, "yolo");
  for (const mode of ["ask", "checker"] as const) {
    setApprovals(hub.db.conn, bot, mode);
    expect([mode, (await started()).mcp?.asking]).toEqual([mode, ["crm"]]);
  }
  setApprovals(hub.db.conn, bot, "yolo");
  const back = await started();
  task(back.sessionId);
  setApprovals(hub.db.conn, bot, "checker");
  expect((await told(back.sessionId))?.asking).toEqual(["crm"]);
});

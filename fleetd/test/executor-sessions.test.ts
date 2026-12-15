// The executor's session calls against a fake node (crates/fleetd/src/hub/executor/fake_node_tests.rs's
// launch_send_interrupt_and_a_permission_answer test): a launch, its retry, a send, a prompt, an interrupt.
import { expect, test } from "bun:test";
import { executors, type HubToNodeSession } from "../src/hub/executor/index.ts";
import { found, launch, send } from "../src/hub/executor/sessions.ts";
import { link } from "../src/hub/link/index.ts";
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

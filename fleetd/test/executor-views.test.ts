// The executor's followed sessions (crates/fleetd/src/hub/executor/fake_node_tests.rs's tail test, thread_view_tests.rs):
// a read follows the session, fetches the outputs its snapshot cut, and the tools answer from it.
import { expect, test } from "bun:test";
import { executors, type HubToNodeSession } from "../src/hub/executor/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { SessionOutput, SessionSummary } from "../src/shared/sessions.ts";
import { AT, kit } from "./work-kit.ts";

const settle = () => Bun.sleep(5);

const session = (id: string, extra: Partial<SessionSummary> = {}): SessionSummary => ({
  sessionId: id,
  projectId: "app",
  title: `work ${id}`,
  status: "idle",
  model: "claude-haiku-5-5",
  effort: "low",
  runtimeMode: "full-access",
  createdAt: AT,
  updatedAt: AT,
  ...extra,
});

/** A node whose calls wait for the test's answer. */
async function node() {
  const k = kit();
  store(k.hub).machineUpsert({ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT });
  const ex = executors(k.hub);
  const calls: HubToNodeSession[] = [];
  ex.attach("devbox", { linkId: 1, send: (f) => void calls.push(f) });
  const reply = (frame: HubToNodeSession, ok: SessionOutput) => ex.handleFrame("devbox", { t: "session_reply", id: frame.id, result: { ok } });
  await settle();
  reply(calls.shift()!, { kind: "done" });
  await ex.awaitLive("devbox");
  ex.handleFrame("devbox", {
    t: "machine_event",
    seq: 1,
    at: AT,
    event: { type: "snapshot", projects: [{ projectId: "app", title: "App", workspaceRoot: "/w", updatedAt: AT }], sessions: [session("s1", { latestRun: { id: "r1", status: "completed", ordinal: 1 } })] },
  });
  await settle();
  return { ...k, ex, calls, reply };
}

test("a session that ran on through a dropped link is followed again once the new link's replay is in", async () => {
  const { ex, calls, reply } = await node();
  const r = { machineId: "devbox", threadId: "s1" };
  ex.handleFrame("devbox", { t: "machine_event", seq: 2, at: AT, event: { type: "session_updated", ...session("s1", { status: "running", activeRunId: "r2" }) } });
  await settle();
  expect(calls.shift()?.call).toEqual({ op: "follow", sessionId: "s1" });
  ex.detachLink("devbox", 1);
  expect(ex.views.isFollowed(r)).toBe(false);
  // Back: the run streamed text only while the link was down, so the replay after the cursor holds nothing of s1.
  ex.attach("devbox", { linkId: 2, send: (f) => void calls.push(f) });
  await settle();
  const subscribe = calls.shift()!;
  expect(subscribe.call).toMatchObject({ op: "subscribe", after: 2 });
  reply(subscribe, { kind: "done" });
  await ex.awaitLive("devbox");
  expect(calls).toEqual([]);
  ex.handleFrame("devbox", { t: "machine_event", seq: 2, at: AT, event: { type: "caught_up" } });
  await settle();
  expect(calls.shift()?.call).toEqual({ op: "follow", sessionId: "s1" });
  expect(ex.views.isFollowed(r)).toBe(true);
  expect(calls).toEqual([]);
});


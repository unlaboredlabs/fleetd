// Through the app tools, two instances, the real executor and the machine link. The node speaks the session
// protocol and answers as the model it actually received, not as the picker or the profile name.
import { afterAll, beforeAll, beforeEach } from "bun:test";
import { CAP_CLAUDE_ACCOUNTS, CAP_CODEX, CAP_EXACT_LEAD, CAP_LAUNCH_AHEAD, CAP_MODEL_ACCOUNTS, CAP_PROFILE_NAMES } from "fleetd/shared/node_link";
import type { RunInfo, SessionCall, SessionSummary, ThreadMessage } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import { check } from "../../src/leads/follow.ts";
import { deliverHeld } from "../../src/leads/chat.ts";
import { database, instance, jobsUntil, key, mcpClient, refreshInstances, type TestDb, stopCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, completed, type Machine, online, running, session, snapshot } from "../tasks/machine.ts";

type Launch = Extract<SessionCall, { op: "launch" }>;
export type Send = Extract<SessionCall, { op: "send" }>;
export type State = { leadRunning?: { model: string }; leadRestarting?: true; leadSwitchError?: string; bot?: { leads?: { model: string } }; refused?: unknown };
export const ref = { machineId: "devbox", projectId: "p1" };
export const opus = "claude-opus-5-6";
export const gemini = "gemini-4-neon";
export const sonnet = "claude-sonnet-5-5";
export let db: TestDb;
export let one: Instance;
export let two: Instance;
export let t: TestTeam;
export let person: Awaited<ReturnType<typeof mcpClient>>;
export let node: Machine;
export const behavior = { seq: 1, hold: false, mismatch: false, runs: false };
export const sessions = new Map<string, SessionSummary>();
export const messages = new Map<string, ThreadMessage[]>();
export const launches: Launch[] = [];
export const sends: Send[] = [];
export const history = new Map<string, RunInfo[]>();
export function report(m: Machine, summary: SessionSummary) {
  sessions.set(summary.sessionId, summary);
  m.say(++behavior.seq, { type: "session_updated", leadModel: summary.model, ...summary });
}
function answer(call: SessionCall, m: Machine): Answer {
  if (call.op === "subscribe") return snapshot(++behavior.seq, [...sessions.values()])(call, m);
  if (call.op === "launch") {
    launches.push(call);
    if (behavior.hold) return;
    const existing = sessions.get(call.sessionId);
    if (existing) return { kind: "launched", summary: existing };
    const summary = session(call.sessionId, { projectId: call.projectId, model: behavior.mismatch ? "wrong" : call.model!, effort: call.effort! });
    report(m, summary);
    return { kind: "launched", summary };
  }
  if (call.op === "follow") {
    const summary = sessions.get(call.sessionId)!;
    return { kind: "snapshot", summary, runs: history.get(call.sessionId) ?? (summary.latestRun ? [summary.latestRun] : []), items: [], messages: messages.get(call.sessionId) ?? [], truncated: false };
  }
  if (call.op === "send") {
    sends.push(call);
    if (behavior.hold) return;
    const model = sessions.get(call.sessionId)?.model;
    if (behavior.runs) report(m, { ...running(call.sessionId, call.runId), model: model! });
    else if (model?.startsWith("claude-") && !("leadGroup" in call)) report(m, { ...completed(call.sessionId, call.runId), model });
    return { kind: "sent", runId: call.runId, queued: call.text.includes("END: translate to French") };
  }
  if (call.op === "answer" && m.calls.some((c) => c.op === "stop" && c.sessionId === call.sessionId)) {
    return { err: { code: "not_found", message: "the run that asked has ended" } };
  }
  if (call.op === "read_file") return;
  return { kind: "done" };
}
export const state = () => person.call<State>("ai_picks_get", ref);
export const pick = (model: string, projectRef = ref) => person.call<State>("ai_picks_set", { ...projectRef, part: "leads", pick: { model, reasoning: "high" } });
export const gen = async () => (await db.admin<{ thread_id: string; session_generation: string }[]>`select thread_id, session_generation from leads where team_id = ${t.id} and project_id = 'p1'`)[0]!;
export const settle = () => jobsUntil(db, [one, two], ["leads.%", "tasks.queue_flush"], () => check(two.service, t.id));
export const human = async (text: string, projectRef = ref, client?: "shortcuts") => {
  const { message } = await person.call<{ message: { messageId: string } }>("chat_send", { projectRef, text, clientRequestId: text, ...(client && { client }) });
  await deliverHeld(two.service, t.id, { projectRef, messageId: message.messageId });
  return message.messageId;
};
// The failed run a person's message is marked "Not answered" by (`ChatMessage.turnFailed`), if any.
export const turnFailed = async (text: string) =>
  (await db.admin<{ f: string | null }[]>`select data ->> 'turnFailed' as f from chat_messages where team_id = ${t.id} and data ->> 'text' = ${text}`)[0]?.f ?? undefined;
export const caps = [CAP_CODEX, CAP_LAUNCH_AHEAD, CAP_PROFILE_NAMES, CAP_EXACT_LEAD, CAP_CLAUDE_ACCOUNTS, CAP_MODEL_ACCOUNTS];

export function setup() {
  beforeAll(async () => {
    Object.assign(behavior, { seq: 1, hold: false, mismatch: false, runs: false });
    sessions.clear();
    messages.clear();
    history.clear();
    launches.length = sends.length = 0;
    clock.at = NOW;
    db = await database();
    one = await instance(db, "node", { clock });
    two = await instance(db, "app", { clock });
    t = await fresh(db, "switching", [one.httpPort, two.httpPort], one);
    node = await online(t, 0, answer, { capabilities: caps });
    await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, 'p_aaaaaaaa', 'Ada', 'owner', 0)`;
    person = await mcpClient([two.httpPort], t.name, await key(db, t.id, "desk", { role: "admin", human: true, person: "p_aaaaaaaa" }));
    await person.call("ai_model_set", { model: sonnet, enabled: true });
    await settle();
    await person.call("lead_start", ref);
    await until(async () => (await state()).leadRunning?.model === opus, "the first lead session");
  });
  beforeEach(() => refreshInstances(db));
  afterAll(async () => {
    await t.stop();
    await stopCluster(db, one, two);
  });
}

export async function reconnect() {
  one = await instance(db, "restarted", { clock });
  node = await online(t, 1, answer, { key: node.node.key, capabilities: caps });
}

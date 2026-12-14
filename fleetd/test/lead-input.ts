// A synthetic node's machine stream, including inputs that join a turn and ones still in its queue.
import type { Hub } from "../src/hub/api/hub.ts";
import { executors } from "../src/hub/executor/index.ts";
import { applyMachineEvent, newShellState } from "../src/hub/executor/shell_mapper.ts";
import { settle } from "../src/node/sessions/state.ts";
import { chat } from "../src/hub/chat/index.ts";
import { bindInput, chatInput } from "../src/hub/leads/inputs.ts";
import { LeadRecords, threadOf } from "../src/hub/leads/records.ts";
import type { ChatMessage, PersonRef, ProjectRef, ThreadRef } from "../src/shared/contracts.ts";
import type { RunInfo, SessionSummary } from "../src/shared/sessions.ts";

export function nodeTurn(hub: Hub, thread: ThreadRef, running: string[], queued: string[] = [], legacy = false) {
  const runs = [...running, ...queued].map((id, i): RunInfo => ({ id, ordinal: i + 1, status: i < running.length ? "running" : "queued" }));
  nodeRuns(hub, thread, "test", runs, legacy);
}

export function nodeRuns(hub: Hub, thread: ThreadRef, model: string, runs: RunInfo[], legacy = false) {
  const state = newShellState();
  const now = new Date(hub.clock.now()).toISOString();
  const session = { sessionId: thread.threadId, projectId: "shop", title: "Lead", model, effort: "low", runtimeMode: "full-access", createdAt: now, updatedAt: now } as SessionSummary;
  settle(session, runs, now);
  if (legacy) {
    delete session.turnRunIds;
    delete session.turnInputsComplete;
  }
  applyMachineEvent(state, 1, { type: "session_updated", ...session }, { machineId: thread.machineId, now, stored: new Map(), baseline: false });
  executors(hub).caughtUp = () => ({ atMs: hub.clock.now(), head: 1 });
  executors(hub).tracked = (r) => r.machineId === thread.machineId ? state.threads.get(r.threadId) : undefined;
}

/** Supply the same two facts as dispatch and the machine stream, without running a model. */
export function answering(hub: Hub, r: ProjectRef, ...messages: ChatMessage[]) {
  const records = new LeadRecords(hub.db);
  if (!records.leadGet(r)) records.leadPut({ projectRef: r, threadId: "th-lead", sessionGeneration: 1, startedAt: new Date(hub.clock.now()).toISOString() });
  const thread = threadOf(records.leadGet(r)!);
  const run = crypto.randomUUID();
  bindInput(hub, r, thread, run, chatInput(...messages));
  nodeTurn(hub, thread, [run]);
}

export function turnFor(hub: Hub, r: ProjectRef, person: PersonRef = { personId: "p-owner", name: "Ola" }) {
  hub.db.conn.query("INSERT OR IGNORE INTO people (person_id, name, role, created_ms) VALUES (?, ?, 'owner', 0)").run(person.personId, person.name);
  const { message } = chat(hub).add(r, { author: "human", person, text: "Check the report", delivery: "turn" });
  answering(hub, r, message);
  // What the lead names as `requestedBy` when it opens an order for this ask.
  return message.messageId;
}

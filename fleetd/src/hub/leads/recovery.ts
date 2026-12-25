import type { ChatMessage, ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import type { InterruptedRun, Trigger } from "../api/lead_lines.ts";
import { leadThread, state as chatStateUpdate, withHeldByRun } from "../chat/flow.ts";
import { chat } from "../chat/index.ts";
import { runInput } from "./inputs.ts";
import { threadOf, type StoredLead } from "./stored.ts";

const binding = "machine_id = ? AND project_id = ? AND thread_machine = ? AND thread_id = ? AND run_id = ?";
const key = (project: ProjectRef, { thread, runId }: InterruptedRun) => [project.machineId, project.projectId, thread.machineId, thread.threadId, runId];

export function finishRecovery(hub: Hub, project: ProjectRef, run: InterruptedRun): void {
  hub.db.conn.query(`UPDATE lead_run_inputs SET recovery = '' WHERE ${binding}`).run(...key(project, run));
}

function endWait(hub: Hub, project: ProjectRef, runId: string, held: ChatMessage[], label: string): void {
  if (!held.length) return;
  const conversation = chat(hub);
  for (const message of held) conversation.setTurnEnd(message, { turnFailed: runId });
  const latest = conversation.lastHuman(project);
  conversation.activity(project, {
    kind: "lead", tone: "danger", source: `lead_failed:${runId}`, label,
    ...(held.some((message) => message.messageId === latest?.messageId) ? { endsWait: true } : {}),
  });
  chatStateUpdate(hub, project);
}

export function failedDispatch(hub: Hub, project: ProjectRef, thread: ThreadRef, runId: string, ids: string[], error: unknown): void {
  const current = leadThread(hub, project);
  if (current?.threadId !== thread.threadId || current.machineId !== thread.machineId) return;
  const held = chat(hub).open(project).filter((message) => ids.includes(message.messageId));
  const failure = error instanceof ToolError ? error.forPerson() : undefined;
  const reason = failure?.fix ? `${failure.message}. ${failure.fix}` : "Could not confirm delivery of the lead’s recovery request.";
  endWait(hub, project, runId, held, `${reason} Check what ran before asking the lead to continue.`);
}

export function pendingRecoveries(hub: Hub, lead: StoredLead): Trigger[] {
  const thread = threadOf(lead);
  const rows = hub.db.all<{ run_id: string; recovery: string }>(`SELECT run_id, recovery FROM lead_run_inputs
    WHERE machine_id = ? AND project_id = ? AND thread_machine = ? AND thread_id = ? AND recovery > ''`,
    [lead.projectRef.machineId, lead.projectRef.projectId, thread.machineId, thread.threadId]);
  return rows.map((row) => {
    const { text, ...pending } = JSON.parse(row.recovery);
    return { kind: "line", line: "cut_off", text, cutOff: { thread, runId: row.run_id, ...pending } };
  });
}

/** Keeps that the lead is to carry on after the run, so a hub that restarts first still sees to it; false when known. */
export const saveRecovery = (hub: Hub, project: ProjectRef, run: InterruptedRun, text: string): boolean =>
  hub.db.conn.query(`INSERT INTO lead_run_inputs (machine_id, project_id, thread_machine, thread_id, run_id, input, recovery)
    VALUES (?, ?, ?, ?, ?, '{"kind":"unknown"}', ?) ON CONFLICT DO UPDATE SET recovery = excluded.recovery WHERE recovery IS NULL`)
    .run(...key(project, run), JSON.stringify({ text, carries: run.carries })).changes > 0;

export async function beginRecovery(hub: Hub, project: ProjectRef, run: InterruptedRun, text: string): Promise<Trigger | undefined> {
  const params = key(project, run);
  if (!saveRecovery(hub, project, run, text)) return;
  const cutOff = await resolveRecovery(hub, project, run);
  if (!cutOff || hub.shutdown.signal.aborted) return;
  if (cutOff.messageIds) {
    hub.db.conn.query(`UPDATE lead_run_inputs SET recovery = ? WHERE ${binding}`)
      .run(JSON.stringify({ text, carries: run.carries, messageIds: cutOff.messageIds }), ...params);
  }
  return { kind: "line", line: "cut_off", text, cutOff };
}

export async function resolveRecovery(hub: Hub, project: ProjectRef, run: InterruptedRun): Promise<InterruptedRun | undefined> {
  const { thread, runId } = run;
  let result: InterruptedRun | undefined;
  await withHeldByRun(hub, project, thread, runId, (held, turn) => {
    const current = leadThread(hub, project);
    if (current?.threadId !== thread.threadId || current.machineId !== thread.machineId) return;
    if (!turn) {
      result = run;
      return;
    }
    const inputs = [...turn].map((id) => runInput(hub, project, thread, id));
    if (inputs.some((input) => input?.kind === "chat") ? held.length > 0 : run.carries) {
      result = { ...run, messageIds: held.map((message) => message.messageId) };
    }
  });
  if (!result && !hub.shutdown.signal.aborted) finishRecovery(hub, project, run);
  return result;
}

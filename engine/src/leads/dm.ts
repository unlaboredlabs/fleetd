// Agent messages (the hub's hub/steer/dm.ts): one agent's words to one to five others of its
// project (`agent_message`). Each recipient's delivery is a steer by the sender, with its receipts; the message and
// where it stands for each recipient are kept whole (agent_messages, agent_message_to), for the person to read and
// audit (chat's `agent_messages`, and the lead call of that name), and every change is an `agent.messaged` or
// `agent.message_updated` event on the project. A note to the whole bot (`to: ["bot"]`) is a message with no
// recipients: nobody is steered or woken, and its agents read the newest at the top of `agents` (`notes`).
//
// The hub sends to each recipient in turn and keeps going past one that refuses. Here all of it is one transaction:
// each recipient's steer runs under a savepoint, so one that refuses leaves nothing of its own behind.
import type { AgentMessageRecipient as PinnedRecipient, HubEventType, ProjectRef, Steer, Task } from "fleetd/contracts";
import { jsTake } from "fleetd/hub/chat/rules";
import { renderEvent } from "fleetd/hub/leads/events";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import type { LeadCall, LeadCaller } from "fleetd/hub/lead_calls/types";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { append, type Service, type Tx } from "../area.ts";
import { isReviewer } from "../train/plan.ts";
import { agentMessagesOf } from "../chat/flow.ts";
import { wakeLead } from "./lead_wakes.ts";
import { oneLine, type SendRun, send, steerTasks, steering } from "./steer.ts";

// The added `queued` outcome can be newer than the fleetd package's type. The other fields stay the package's.
type AgentMessageOutcome = PinnedRecipient["outcome"] | "queued";
type AgentMessageRecipient = Omit<PinnedRecipient, "outcome"> & { outcome: AgentMessageOutcome };

/** The most recipients one agent's messages reach in a minute: room for any real exchange, a stop for a loop. */
export const PER_MINUTE = 20;
/** `to: ["bot"]`: a note to every agent of the bot. */
export const BOT = "bot";
/** A note is one line of at most this many characters: a claim or a finding, not a dump. */
export const NOTE_MAX = 300;
/** The notes `agents` shows: the newest, while their sender's task is live and for a day at most. */
export const NOTES_SHOWN = 10;
export const NOTE_MS = 24 * 3_600_000;

const hhmm = (ms: number) => isoMs(ms).slice(11, 16);
const sameRef = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/**
 * Sends `text` from `from` to each of `to` (repeats dropped), and keeps it. A recipient that can't take it is
 * `refused` in the answer, not an error: the others still get it.
 */
export async function sendMessage(run: SendRun, from: Task, to: string[], text: string) {
  const { tx, clock, service } = run;
  const seam = steerTasks(service).tasks;
  const ids = [...new Set(to)];
  const toBot = ids.includes(BOT);
  if (from.kind === "review" && await isReviewer(tx, from.taskId)) throw new ToolError("forbidden", "Train reviewers work independently. Send findings through report.");
  if (toBot) noteRule(from, ids, text);
  const now = clock.now();
  // A note counts as one recipient.
  const [{ sent } = { sent: 0 }] = await tx<{ sent: number }[]>`
    select ((select count(*) from agent_message_to t join agent_messages m on m.n = t.message_n
               where m.from_task = ${from.taskId} and m.sent_ms > ${now - 60_000})
          + (select count(*) from agent_messages where from_task = ${from.taskId} and sent_ms > ${now - 60_000} and to_bot = 1))::int as sent`;
  if (sent + ids.length > PER_MINUTE) {
    throw new ToolError(
      "forbidden",
      `${from.taskId}'s messages reached ${sent} agents in the last minute; ${PER_MINUTE} is the most.`,
      "Put what is left in one message a minute from now. If agents are going back and forth, ask your lead with ask_lead instead.",
    );
  }
  const r = from.projectRef;
  const [row] = await tx<{ n: string }[]>`
    insert into agent_messages (machine_id, project_id, from_task, from_title, text, sent_ms, to_bot)
    values (${r.machineId}, ${r.projectId}, ${from.taskId}, ${from.title}, ${text}, ${now}, ${toBot ? 1 : 0}) returning n`;
  const n = Number(row?.n);
  const id = `M${n}`;
  if (toBot) {
    await emit(tx, clock, "agent.messaged", r, id, from.taskId, [], text, true);
    await wakeLead(tx, clock, r, { kind: "line", line: "quiet", text: renderEvent({ kind: "agent_messaged", from: from.taskId, to: "the bot", message: id, text }) });
    return {
      messageId: id,
      to: [],
      toBot: true,
      next: `${id} is up as a note to the bot: its agents (reviews aside) see it at the top of \`agents\` while you are live, a day at most. It wakes nobody: write to an agent by id when it must act on it. Carry on.`,
    };
  }
  const recipients: AgentMessageRecipient[] = [];
  for (const [pos, taskId] of ids.entries()) {
    const found = await seam.task(tx, taskId);
    const before = found && sameRef(found.projectRef, r) ? found : undefined;
    let outcome: AgentMessageOutcome;
    let steerN: number | undefined;
    let detail: string | undefined;
    let at: number | undefined = now;
    await tx`savepoint agent_message`;
    try {
      const steer = await send(run, { kind: "agent", from, message: id }, { target: { taskId }, text, mode: "queue", refs: [], attached: [], clientRequestId: `${id}:${taskId}` });
      await tx`release savepoint agent_message`;
      steerN = Number(steer.id.slice(1));
      if (steer.held === true) {
        outcome = before?.state === "queued" ? "held" : (await seam.wakeDue(tx, taskId)) ? "woke" : "not_woken";
        detail = steer.detail;
      } else {
        outcome = "queued";
        at = undefined;
      }
    } catch (error) {
      await tx`rollback to savepoint agent_message`;
      outcome = "refused";
      detail = error instanceof Error ? error.message : String(error);
    }
    await tx`insert into agent_message_to (message_n, pos, task_id, title, steer_n, outcome, at_ms, detail)
      values (${n}, ${pos}, ${taskId}, ${before?.title ?? null}, ${steerN ?? null}, ${outcome}, ${at ?? null}, ${detail ?? null})`;
    recipients.push({
      taskId,
      ...(before !== undefined ? { title: before.title } : {}),
      outcome,
      ...(at !== undefined ? { at: isoMs(at) } : {}),
      ...(detail !== undefined ? { detail } : {}),
    });
  }
  await emit(tx, clock, "agent.messaged", r, id, from.taskId, recipients, text);
  // The lead's quiet copy, with its next wake.
  const names = recipients.map((t) => (t.outcome === "delivered" || t.outcome === "woke" ? t.taskId : `${t.taskId} (${t.outcome.replace("_", " ")})`));
  await wakeLead(tx, clock, r, { kind: "line", line: "quiet", text: renderEvent({ kind: "agent_messaged", from: from.taskId, to: names.join(", "), message: id, text }) });
  return { messageId: id, to: recipients, next: next(id, recipients) };
}

/** A note is one line of at most NOTE_MAX characters, to the bot alone, from an agent that isn't a review. */
function noteRule(from: Task, ids: string[], text: string): void {
  if (from.kind === "review") {
    throw new ToolError("forbidden", `${from.taskId} is a review, and a review posts no notes to the bot.`, "Put what you found in your verdict (report), or write to an agent by id.");
  }
  if (ids.length > 1) throw new ToolError("invalid", 'A note goes to the bot alone: to: ["bot"].', "Send the note, then write to the agents by id in a message of its own.");
  if (/[\r\n]/u.test(text.trim())) throw new ToolError("invalid", "A note to the bot is one line.", "Say the claim or finding in one line; a handoff with details goes to an agent by id.");
  const length = [...text.trim()].length;
  if (length > NOTE_MAX) {
    throw new ToolError("invalid", `A note to the bot is at most ${NOTE_MAX} characters, and this one is ${length}.`, "Keep it to the claim or finding (\"moving the version in #404\"); details go to an agent by id.");
  }
}

/** What the sender is told: where it stands for each recipient, and what to do when that isn't enough. */
function next(id: string, to: AgentMessageRecipient[]): string {
  const lines = to.map((r) => {
    const t = r.taskId;
    switch (r.outcome) {
      case "queued":
        return `${t} is queued for delivery; no receipt yet.`;
      case "delivered":
        return `${t} received it.`;
      case "held":
        return `${t} hasn't started yet, and gets it when it does.`;
      case "woke":
        return `${r.detail ?? `${t} has a wake scheduled`}.`;
      case "not_woken":
        return `${r.detail ?? `${t} has ended and isn't woken by agents`}. If you need ${t} now, ask your lead with ask_lead.`;
      default:
        return `${t} didn't get it: ${r.detail ?? "refused"}`;
    }
  });
  return `${id} recorded. ${lines.join(" ")} Replies, if any, arrive as messages: carry on.`;
}

async function emit(tx: Tx, clock: Clock, type: HubEventType, r: ProjectRef, id: string, from: string, to: AgentMessageRecipient[], text: string, toBot = false): Promise<void> {
  const data = {
    messageId: id,
    from,
    to: to.map((t) => ({ taskId: t.taskId, outcome: t.outcome, ...(t.detail !== undefined ? { detail: t.detail } : {}) })),
    ...(toBot ? { toBot: true } : {}),
    text: jsTake(text, 120),
  };
  const summary = `${id} from ${from} to ${toBot ? "the bot" : to.map((t) => t.taskId).join(", ")}: '${oneLine(text, 120)}'`;
  await append(tx, clock, { at: isoMs(clock.now()), type, machineId: r.machineId, projectId: r.projectId, summary: jsTake(summary, 200), data });
}

/**
 * A recipient's steer moved, in the transaction that moved it: taken in, it is delivered (a woken one stays woke); one
 * that failed or expired was never sent. A change is an `agent.message_updated` with every recipient as it stands.
 */
export async function onSteer(tx: Tx, clock: Clock, steer: Steer): Promise<void> {
  const [row] = await tx<{ message_n: string; pos: string; outcome: string; at_ms: string | null }[]>`
    select message_n, pos, outcome, at_ms from agent_message_to where steer_n = ${Number(steer.id.slice(1))}`;
  if (!row) return;
  const now = clock.now();
  let outcome: AgentMessageOutcome;
  let detail: string | null = null;
  let at: number;
  switch (steer.stage) {
    case "delivered":
    case "acknowledged":
    case "unacknowledged":
      if (steer.deliveredAt === undefined) {
        outcome = "refused";
        detail = "the run ended without confirming delivery";
        at = now;
        break;
      }
      if (row.outcome === "woke" || (row.outcome === "delivered" && row.at_ms !== null)) return;
      outcome = "delivered";
      at = parseMs(steer.deliveredAt) ?? now;
      break;
    case "failed":
    case "expired":
    case "withdrawn":
      if (row.outcome === "refused") return;
      outcome = "refused";
      detail = steer.detail ?? steer.stage;
      at = now;
      break;
    default:
      return;
  }
  await tx`update agent_message_to set outcome = ${outcome}, at_ms = ${at}, detail = ${detail} where message_n = ${row.message_n} and pos = ${row.pos}`;
  const [head] = await tx<{ machine_id: string; project_id: string; from_task: string; text: string }[]>`
    select machine_id, project_id, from_task, text from agent_messages where n = ${row.message_n}`;
  if (!head) return;
  const to = await tx<{ task_id: string; outcome: string; detail: string | null }[]>`
    select task_id, case when outcome = 'delivered' and at_ms is null then 'queued' else outcome end as outcome, detail from agent_message_to where message_n = ${row.message_n} order by pos`;
  const recipients = to.map((t): AgentMessageRecipient => ({ taskId: t.task_id, outcome: t.outcome as AgentMessageOutcome, ...(t.detail !== null ? { detail: t.detail } : {}) }));
  await emit(tx, clock, "agent.message_updated", { machineId: head.machine_id, projectId: head.project_id }, `M${row.message_n}`, head.from_task, recipients, head.text);
}

/**
 * The notes to the bot `agents` shows its agents, newest first: "M12 T12 14:44: updating the parser in #42". Only
 * those whose sender's task is live (queued, running or idle), from the last day, NOTES_SHOWN at most.
 */
export async function notes(tx: Tx, r: ProjectRef, now: number): Promise<string[]> {
  const rows = await tx<{ n: string; from_task: string; text: string; sent_ms: string }[]>`
    select m.n, m.from_task, m.text, m.sent_ms from agent_messages m
      join tasks t on t.n = substr(m.from_task, 2)::bigint
    where m.machine_id = ${r.machineId} and m.project_id = ${r.projectId} and m.to_bot = 1 and m.sent_ms > ${now - NOTE_MS}
      and t.state in ('queued', 'running', 'idle')
    order by m.n desc limit ${NOTES_SHOWN}`;
  return rows.map((row) => `M${row.n} ${row.from_task} ${hhmm(Number(row.sent_ms))}: ${oneLine(row.text, NOTE_MAX)}`);
}

/** The lead call `agent_message`: a task's agent writes to others of its project. */
export async function agentMessage(service: Service, team: string, caller: LeadCaller, call: LeadCall): Promise<Record<string, unknown>> {
  if (caller.agent.kind !== "task") {
    throw new ToolError("invalid", "agent_message is one agent's message to others, and this call comes from no task.", "A lead steers its agents with message_agent.");
  }
  const fromId = caller.agent.taskId;
  const { to, text } = call as { to?: unknown; text?: unknown };
  if (!Array.isArray(to) || typeof text !== "string" || !text) throw new ToolError("invalid", "Not an agent message.");
  return await steering(service, team, async (run) => {
    const from = await steerTasks(service).tasks.task(run.tx, fromId);
    if (!from) throw new ToolError("not_found", `No task ${fromId}.`, "Call orders_board to see open orders and their agents.");
    return await sendMessage(run, from, to.map(String), text);
  });
}

/** The lead call `agent_messages`: what the project's agents wrote to each other, newest first. */
export async function agentMessagesCall(service: Service, team: string, caller: LeadCaller, call: LeadCall): Promise<Record<string, unknown>> {
  const { taskId, before, limit } = call as { taskId?: unknown; before?: unknown; limit?: unknown };
  const page = await service.db.transaction(team, (tx) =>
    agentMessagesOf(tx, caller.projectRef, typeof taskId === "string" ? taskId : undefined, typeof before === "string" ? before : undefined, typeof limit === "number" ? limit : 20),
  );
  return { ...page, ...(page.more ? { next: "Older ones remain: call again with before, the id of the oldest here." } : {}) };
}

import type { ChatMessage, ProjectRef, ThreadRef } from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { eventsFirst, type Tx } from "../area.ts";
import { recordActivity, stoppedAfter } from "../chat/activity.ts";
import { finishDraft } from "../orders/draft_delivery.ts";
import { setDelivery, setHeld } from "../chat/messages.ts";
import { sendRunId } from "../tasks/executor/run_id.ts";
import { chatRequestId, machineBack } from "../tasks/queue/index.ts";
import { openQuestions } from "./fresh.ts";
import { startRoot } from "./lead_wakes.ts";
import { stoppedSince } from "./recovery.ts";
import { heldTurns } from "./unanswered.ts";
import { resultMoved } from "./owed.ts";
import { bindSend, type Origin } from "./requester.ts";
import { moveOrderSteer } from "./steer.ts";

export const removedQueue = (machine: string) => `removed:${machine}`;
export const removedSource = (machine: string) => machine.replace(/^removed:/, "");

async function stoppedChat(tx: Tx, clock: Clock, bot: ProjectRef, message: ChatMessage): Promise<void> {
  await tx`insert into lead_unsent_messages (bot_machine_id, bot_project_id, message_id)
    values (${bot.machineId}, ${bot.projectId}, ${message.messageId}) on conflict do nothing`;
  await setDelivery(tx, clock, message, "stopped");
}

/** What a start that is over held: with no `retryRun`, a person's Stop ended it, and with it what its presser asked (`own`). */
export async function holdStartMessages(tx: Tx, clock: Clock, bot: ProjectRef, thread: ThreadRef, seq: number, retryRun?: string, turnRunIds: string[] = [], own: (m: ChatMessage) => boolean = () => true): Promise<void> {
  const root = await startRoot(tx, bot, thread, seq);
  if (retryRun) await tx`update lead_run_inputs set input = (input::jsonb || ${root}::jsonb)::text
    where machine_id = ${bot.machineId} and project_id = ${bot.projectId} and thread_machine = ${thread.machineId}
      and thread_id = ${thread.threadId} and run_id = ${retryRun} and input::jsonb ->> 'kind' = 'unknown'`;
  const interrupted = root.retryOf ? [root.retryOf, ...turnRunIds] : turnRunIds;
  if (!interrupted.length) return;
  const open = await openQuestions(tx, bot);
  if (!open.length) return;
  const messages = await heldTurns(tx, bot, open, thread, { interrupted });
  for (const id of messages.keys()) {
    if (retryRun) {
      await tx`insert into lead_unsent_messages (bot_machine_id, bot_project_id, message_id, unconfirmed_run)
        values (${bot.machineId}, ${bot.projectId}, ${id}, ${retryRun}) on conflict do nothing`;
    } else {
      const [row] = await tx<{ data: ChatMessage }[]>`select data from chat_messages where machine_id = ${bot.machineId}
        and project_id = ${bot.projectId} and data ->> 'messageId' = ${id} for update`;
      if (row && own(row.data)) await stoppedChat(tx, clock, bot, row.data);
    }
  }
}

export async function settleStartRetry(tx: Tx, clock: Clock, run: string, confirmedSeq?: number): Promise<void> {
  await eventsFirst(tx);
  const messages = await tx<{ data: ChatMessage; latest: boolean }[]>`select c.data, not exists (
      select 1 from chat_messages newer where newer.machine_id = c.machine_id and newer.project_id = c.project_id
        and newer.seq > c.seq and newer.data ->> 'author' = 'human' and newer.data -> 'history' is null) as latest
    from chat_messages c join lead_unsent_messages u on u.bot_machine_id = c.machine_id and u.bot_project_id = c.project_id
      and u.message_id = c.data ->> 'messageId' where u.unconfirmed_run = ${run} for update of c`;
  const bot = messages[0]?.data.projectRef;
  if (!bot) return;
  if (confirmedSeq !== undefined) {
    await tx`delete from lead_unsent_messages where unconfirmed_run = ${run}`;
    if (await stoppedSince(tx, bot, confirmedSeq)) {
      for (const { data } of messages) await stoppedChat(tx, clock, bot, data);
    }
    return;
  }
  for (const { data } of messages) if (data.delivery !== "turn") await setDelivery(tx, clock, data, "unconfirmed");
  const text = "The lead's start retry may have reached its computer. Delivery wasn't confirmed. Check what ran before sending your message again.";
  await recordActivity(tx, clock, bot, { kind: "lead", tone: "warning", label: "Delivery unconfirmed", text, detail: text,
    source: `retry_unconfirmed:${run}`, ...(messages.some((message) => message.latest) ? { endsWait: true } : {}) });
}

export async function retireStartRetries(tx: Tx, clock: Clock, thread: ThreadRef): Promise<void> {
  const retired = await tx<{ client_request_id: string; sent_ms: string | null }[]>`delete from queued_writes
    where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and send_schedule ? 'retrySeq' returning client_request_id, sent_ms`;
  for (const row of retired) if (row.sent_ms !== null) await settleStartRetry(tx, clock, sendRunId(thread, row.client_request_id));
}

export async function moveWrites(tx: Tx, clock: Clock, bot: ProjectRef, from: ThreadRef, to: ThreadRef, sourceRemoved = false): Promise<boolean> {
  const linked = from.machineId !== RUNNER_ID;
  const removing = to.machineId === removedQueue(from.machineId);
  const removed = removing || removedSource(from.machineId) !== from.machineId;
  if (linked) {
    const stopped = await tx<{ data: ChatMessage }[]>`select data from chat_messages c where machine_id = ${bot.machineId} and project_id = ${bot.projectId}
      and (${sourceRemoved || removed} or not exists (select 1 from machines where machine_id = ${from.machineId}))
      and held = 1 and ${stoppedAfter(tx)}
      order by c.n for update`;
    for (const { data } of stopped) {
      await setHeld(tx, data, false);
      await stoppedChat(tx, clock, bot, data);
    }
  }
  await retireStartRetries(tx, clock, from);
  const writes = await tx<{ write_id: string; client_request_id: string; sent_ms: string | null; steer_id: string | null; draft_id: string | null }[]>`
    select write_id, client_request_id, sent_ms, steer_id, draft_id from queued_writes where machine_id = ${from.machineId} and thread_id = ${from.threadId}
      and (not ${removing} or (wake_id is null and steer_riders is null))
      and (${linked} or sending_ms is null or sending_ms < ${clock.now()}) order by write_id for update`;
  let moved = false;
  for (const { write_id, client_request_id: request, sent_ms, steer_id, draft_id } of writes) {
    const old = sendRunId(from, request);
    const message = request.startsWith(chatRequestId("")) ? request.slice(chatRequestId("").length) : undefined;
    if (steer_id && !(await moveOrderSteer(tx, clock, bot, from, to, steer_id, request, linked && sent_ms !== null, removing))) {
      await tx`delete from queued_writes where write_id = ${write_id}`;
      continue;
    }
    if (linked && sent_ms !== null) {
      await tx`delete from queued_writes where write_id = ${write_id}`;
      if (draft_id) {
        await finishDraft(tx, draft_id, "uncertain");
        continue;
      }
      let endsWait = false;
      if (message) {
        await eventsFirst(tx);
        await tx`insert into lead_unsent_messages (bot_machine_id, bot_project_id, message_id, unconfirmed_run)
          values (${bot.machineId}, ${bot.projectId}, ${message}, ${old})
          on conflict (team_id, bot_machine_id, bot_project_id, message_id) do update set unconfirmed_run = excluded.unconfirmed_run`;
        const [receipt] = await tx<{ data: ChatMessage }[]>`update chat_messages set delivery_run_id = coalesce(delivery_run_id, ${old})
          where machine_id = ${bot.machineId} and project_id = ${bot.projectId} and data ->> 'messageId' = ${message}
            and (delivery_run_id is null or delivery_run_id = ${old}) returning data`;
        if (receipt && receipt.data.delivery !== "turn") {
          await setDelivery(tx, clock, receipt.data, "unconfirmed");
          endsWait = receipt.data.author === "human" && !(await tx`select 1 from chat_messages
            where machine_id = ${bot.machineId} and project_id = ${bot.projectId} and seq > ${receipt.data.seq}
              and data ->> 'author' = 'human' and data -> 'history' is null limit 1`).length;
        }
      }
      const text = `${message ? `Message ${message}` : steer_id ? `Steer ${steer_id}` : "A queued update"} may have reached ${from.machineId} before the lead moved. Delivery wasn't confirmed. Check what ran before sending it again.`;
      await recordActivity(tx, clock, bot, { kind: "lead", tone: "warning", label: "Delivery unconfirmed", text, detail: text, source: `move_unconfirmed:${old}`, ...(endsWait ? { endsWait: true } : {}) });
      continue;
    }
    if (draft_id && (await tx`select 1 from workstreams where machine_id = ${bot.machineId} and project_id = ${bot.projectId}
      and 'W' || n = ${draft_id} and (state = 'stopped' or draft_retired)`).length) {
      await tx`delete from queued_writes where write_id = ${write_id}`;
      continue;
    }
    if (removed && message) {
      const [chat] = await tx<{ data: ChatMessage; stopped: boolean }[]>`select data, ${stoppedAfter(tx)} as stopped from chat_messages c where machine_id = ${bot.machineId} and project_id = ${bot.projectId}
          and data ->> 'messageId' = ${message} and held = 0 and (delivery_run_id is null or delivery_run_id = ${old})`;
      if (!chat || chat.stopped) {
        await tx`delete from queued_writes where write_id = ${write_id}`;
        if (chat?.stopped) await stoppedChat(tx, clock, bot, chat.data);
        continue;
      }
    }
    const [input] = await tx<{ origin: Origin & { asked?: string[] } }[]>`select input::jsonb as origin from lead_run_inputs
      where machine_id = ${bot.machineId} and project_id = ${bot.projectId} and thread_machine = ${from.machineId} and thread_id = ${from.threadId} and run_id = ${old}`;
    if (removed && !message && !steer_id) {
      const owner = input?.origin;
      if (!owner || owner.kind === "steer" || (owner.kind === "order" && !(await tx`select 1 from workstreams
        where machine_id = ${bot.machineId} and project_id = ${bot.projectId} and 'W' || n = ${owner.workstreamId} and state <> 'stopped'`).length)) {
        await tx`delete from queued_writes where write_id = ${write_id}`;
        continue;
      }
    }
    await tx`update queued_writes set machine_id = ${to.machineId}, thread_id = ${to.threadId} where write_id = ${write_id}`;
    if (input) await bindSend(tx, bot, to, request, input.origin, input.origin.asked);
    const next = sendRunId(to, request);
    await resultMoved(tx, bot, old, next);
    if (message) await tx`update chat_messages set delivery_run_id = ${next} where machine_id = ${bot.machineId} and project_id = ${bot.projectId}
      and (delivery_run_id = ${old} or (delivery_run_id is null and held = 0 and data ->> 'messageId' = ${message} and data ->> 'delivery' = 'queued'))`;
    moved = true;
  }
  if (moved && !removing) await machineBack(tx, to.machineId);
  return moved;
}

/**
 * The person's messages of bot `r` a move's launch carried to a machine removed before its answer came back: they may
 * have run there, so no start of the lead carries them as unanswered again (./fresh.ts).
 */
export async function unsentAgain(tx: Tx, r: ProjectRef): Promise<Set<string>> {
  const found = await tx<{ message_id: string }[]>`select message_id from lead_unsent_messages
    where bot_machine_id = ${r.machineId} and bot_project_id = ${r.projectId}`;
  return new Set(found.map((row) => row.message_id));
}

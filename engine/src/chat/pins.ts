// A chat's pinned messages (the hub's chat/pins.ts), the same for everyone in it: who pinned each and when, a row in
// chat_message_pins, written in the call's transaction with the event `chat.message_pins`. Every app that reads the
// bot's machine sees that event, on whichever instance it is connected to, and reads the list again: the list itself
// doesn't fit an event. A pinned message that is gone is left out of the list, and its row goes with the next pin or
// unpin of the chat.
import type { ChatMessage, ChatMessagePin, ChatMessagePinInput, ChatMessagePinsEventData, ChatMessagePinsInput, ChatMessagePinsOutput, PersonId, PersonRef, ProjectRef } from "fleetd/contracts";
import { unmarkedStored } from "fleetd/hub/chat/answers";
import { firstLine } from "fleetd/hub/chat/find_rules";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { append, type Call, requireRole, type Tx } from "../area.ts";
import { isChatVisible } from "./activity.ts";
import { privateMemory } from "./memory_events.ts";

/** The pins a chat keeps at most: the next is refused until one is unpinned. */
export const CHAT_PINS_MAX = 50;

/** `r`'s pins, newest pinned first, each with what its message says and who pinned it by their name now; a gone message is left out. */
export async function pinsOf(tx: Tx, r: ProjectRef): Promise<ChatMessagePin[]> {
  const rows = await tx<{ pinned_ms: string; person_id: string; name: string; data: ChatMessage }[]>`
    select p.pinned_ms, p.person_id, coalesce(pp.name, p.person_name) as name, m.data from chat_message_pins p
    join chat_messages m on m.n = p.message_n and m.machine_id = p.machine_id and m.project_id = p.project_id
    left join people pp on pp.person_id = p.person_id
    where p.machine_id = ${r.machineId} and p.project_id = ${r.projectId} order by p.pinned_ms desc, p.message_n desc`;
  return rows.filter(({ data: m }) => isChatVisible(m)).map(({ pinned_ms, person_id, name, data: m }) => ({
    messageId: m.messageId,
    seq: m.seq,
    pinnedAt: isoMs(Number(pinned_ms)),
    pinnedBy: { personId: person_id as PersonId, name },
    author: m.author,
    ...(m.by !== undefined ? { by: m.by } : {}),
    ...(m.person !== undefined ? { person: m.person } : {}),
    createdAt: m.createdAt,
    text: firstLine(unmarkedStored(m)),
  }));
}

const notInChat = (id: string) => new ToolError("not_found", `${id} is not a message of this chat.`);

/** Pins or unpins message `messageId` of `r`'s chat for `by`, and says whether anything changed. */
async function setPin(tx: Tx, clock: Clock, r: ProjectRef, messageId: string, pinned: boolean, by: PersonRef): Promise<boolean> {
  if (!/^m[0-9]+$/.test(messageId)) throw notInChat(messageId);
  const n = Number(messageId.slice(1));
  // One write at a time per chat, so two pins at once can't both pass the cap.
  await tx`select pg_advisory_xact_lock(hashtext('chat_message_pins'), hashtext(${`${r.machineId}/${r.projectId}`}))`;
  // The rows of messages that are gone go first, so they never count against the cap.
  await tx`delete from chat_message_pins p where p.machine_id = ${r.machineId} and p.project_id = ${r.projectId}
    and not exists (select 1 from chat_messages m where m.n = p.message_n and m.machine_id = p.machine_id and m.project_id = p.project_id)`;
  if (!pinned) {
    return (await tx`delete from chat_message_pins where machine_id = ${r.machineId} and project_id = ${r.projectId} and message_n = ${n} returning 1`).length > 0;
  }
  const [row] = await tx<{ data: ChatMessage }[]>`select data from chat_messages where n = ${n} and machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  if (!row || privateMemory(row.data)) throw notInChat(messageId);
  const [held] = await tx<{ k: string; has: boolean }[]>`select count(*) as k, coalesce(bool_or(message_n = ${n}), false) as has
    from chat_message_pins where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  if (held?.has) return false;
  if (Number(held?.k ?? 0) >= CHAT_PINS_MAX) throw new ToolError("invalid", `This chat already has ${CHAT_PINS_MAX} pinned messages.`, "Unpin one first.");
  await tx`insert into chat_message_pins (machine_id, project_id, message_n, pinned_ms, person_id, person_name)
    values (${r.machineId}, ${r.projectId}, ${n}, ${clock.now()}, ${by.personId}, ${by.name})`;
  return true;
}

/** `chat_message_pins`: the chat's pins. */
export async function messagePins({ tx, caller }: Call, input: ChatMessagePinsInput): Promise<ChatMessagePinsOutput> {
  requireRole(caller, "read", input.projectRef.machineId);
  return { pins: await pinsOf(tx, input.projectRef) };
}

/** `chat_message_pin`: a person pins or unpins a message of the chat, for everyone in it. Pinning twice keeps the first pin. */
export async function messagePin({ tx, caller, clock }: Call, input: ChatMessagePinInput): Promise<ChatMessagePinsOutput> {
  const r = input.projectRef;
  requireRole(caller, "operate", r.machineId);
  const person = caller.kind === "human" ? caller.person : undefined;
  const [row] = person ? await tx<{ name: string; removed: boolean }[]>`select name, removed_ms is not null as removed from people where person_id = ${person.personId}` : [];
  if (!person || !row || row.removed) throw new ToolError("forbidden", "Only a person pins a chat's messages, from one of their own devices.", "Pin it in the fleetd app.");
  const by: PersonRef = { personId: person.personId, name: row.name };
  if (await setPin(tx, clock, r, input.messageId, input.pinned, by)) {
    const data: ChatMessagePinsEventData = { projectRef: r, messageId: input.messageId, pinned: input.pinned, by };
    await append(tx, clock, {
      at: isoMs(clock.now()),
      type: "chat.message_pins",
      machineId: r.machineId,
      projectId: r.projectId,
      summary: input.pinned ? `${by.name} pinned a message` : `${by.name} unpinned a message`,
      data,
    });
  }
  return { pins: await pinsOf(tx, r) };
}

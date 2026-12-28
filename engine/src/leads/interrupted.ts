// A person's message sent with Send Now while the lead's turn holds earlier messages no reply has answered (the hub's
// chat `interrupted`): Send Now puts the new message first, it doesn't stop or drop the
// earlier ones. So, never guessing what the turn did or whose ask is whose:
//
// - At its delivery, the message keeps the ids of the person's messages bound to the running turn's inputs that no
//   reply has answered (`interrupted`, oldest first, never itself, never a held one), and the lead reads them after its
//   text as information only: answer this first, then say for each of the sender's own whether it carries on or leaves
//   it, checking what it already did before doing any of it again. Another person's message is theirs: the lead only
//   says where it stands, and the run is bound to it too (`inputOf`, ./requester.ts), so the turn speaks for no single
//   person and nothing in it becomes the sender's.
// - Each such id stays open until a lead reply names it (`addressed`, ../chat/whom.ts): an unmarked reply answers the
//   new message only, and an answer to a later message (C) doesn't account for it either. Once a completed turn leaves
//   the lead idle with the person's latest message answered, or said to have no reply, each id still open gets one
//   line in the chat (`interruptedLine`, source `interrupted:<id>`, a wait-ending warning shown again on reopen until
//   the next message), and the ids are taken off the message: said once,
//   kept in the chat on reopen, never a wake or a replay. The line claims only what is known: no reply confirmed what
//   became of it, not that its work stopped.
import type { ChatMessage, ProjectRef } from "fleetd/contracts";
import { answerQuote } from "fleetd/hub/chat/answers";
import type { Clock } from "fleetd/shared/clock";
import type { Tx } from "../area.ts";
import { clipLabel, recordActivity } from "../chat/activity.ts";
import { active, chatOrigin, type Origin } from "./requester.ts";
import { answering, answers } from "./unanswered.ts";

export type Interrupted = ChatMessage & { interrupted?: string[] };

const nOf = (id: string): number => (/^m[1-9][0-9]{0,15}$/.test(id) ? Number(id.slice(1)) : 0);

/** The name the lead's prompt gives a message's writer (./chat.ts `textFor`). */
const writerOf = (m: ChatMessage) => m.person?.name || "the human";

/** Whether `m` is another person's than `by`'s. */
const another = (m: ChatMessage, by: ChatMessage["person"]) => m.person !== undefined && m.person.personId !== by?.personId;

/**
 * The person's messages the lead's running turn holds (its inputs' chat messages, ./requester.ts `active`) that no
 * reply has answered, with those they keep as interrupted that no reply has named, oldest first, but `message` itself,
 * a held one or one of history. None when the turn's inputs
 * can't be read: nothing is claimed without the turn's own record.
 */
export async function interruptedBy(tx: Tx, r: ProjectRef, threadId: string, message: ChatMessage): Promise<ChatMessage[]> {
  const turn = await active(tx, r, threadId);
  if (!turn) return [];
  const rows = await tx<{ origin: Origin }[]>`select input::jsonb as origin from lead_run_inputs where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and thread_machine = ${turn.machine} and thread_id = ${threadId} and run_id = any(${tx.array(turn.ids, "text")})`;
  const ids = [...new Set(rows.flatMap((row) => (row.origin.kind === "chat" ? row.origin.messageIds : [])))].filter((id) => id !== message.messageId);
  const ns = ids.map(nOf).filter((n) => n > 0);
  if (ns.length === 0) return [];
  const held = await tx<{ seq: string; data: ChatMessage }[]>`select seq, data from chat_messages
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and n = any(${tx.array(ns, "int8")}) and held = 0
      and data ->> 'author' = 'human' and data -> 'history' is null order by seq`;
  const open: { seq: string; data: Interrupted }[] = [];
  for (const row of held) {
    const [answered] = await tx`select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and seq > ${row.seq} and data ->> 'author' = 'lead' and data -> 'history' is null and ${answers(tx, row.data.messageId)} limit 1`;
    if (!answered) open.push(row);
  }
  // What a held message itself keeps as interrupted, not named by a reply since, goes too, and so on down a chain of
  // Send Nows: the new message's note and its own `interrupted` name every message still waiting on the work it
  // pushes aside (as ./interruptedLines closes them).
  const seen = new Set([message.messageId, ...open.map((m) => m.data.messageId)]);
  for (let i = 0; i < open.length; i++) {
    const carrier = open[i]!;
    for (const id of carrier.data.interrupted ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      const [named] = await tx`select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
        and seq > ${carrier.seq} and data ->> 'author' = 'lead' and data -> 'history' is null and ${answering(tx)} and data -> 'addressed' ? ${id} limit 1`;
      if (named) continue;
      const [row] = await tx<{ seq: string; data: ChatMessage }[]>`select seq, data from chat_messages where machine_id = ${r.machineId}
        and project_id = ${r.projectId} and n = ${nOf(id)} and held = 0 and data ->> 'author' = 'human' and data -> 'history' is null`;
      if (row) open.push(row);
    }
  }
  return open.sort((a, b) => Number(a.seq) - Number(b.seq)).map((m) => m.data);
}

/** `a`, `a and b`, `a, b and c`. */
const listed = (items: string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/**
 * What the lead reads after the Send Now message's text and files: which of the person's messages its turn held unanswered,
 * as information, never a request of its own. `sent`: the Send Now message, whose sender's ask it is; another person's
 * message is named as theirs, to act on only as they asked. The answer opens with `sent`'s marker: beside a paragraph
 * marked for a held message, an unmarked one names nothing (../chat/whom.ts), so the new message would stay open.
 */
export function interruptedNote(held: ChatMessage[], sent: ChatMessage): string {
  if (held.length === 0) return "";
  const by = sent.person;
  const named = held.map((m) => {
    const mark = `[${m.messageId}] "${answerQuote(m)}"`;
    return another(m, by) ? `${mark} (${writerOf(m)}'s ask)` : mark;
  });
  const own = held.filter((m) => !another(m, by));
  const theirs = held.filter((m) => another(m, by));
  const marks = (ms: ChatMessage[]) => ms.map((m) => `[${m.messageId}]`).join(" ");
  const one = held.length === 1;
  // Another person's ask is theirs to carry on: the sender's turn never acts for them, so it only says where it stands.
  const ownLine = own.length === 0 ? "" : ` Then open a paragraph with ${marks(own)} and say whether you carry on or leave ${own.length === 1 ? "it" : "each"}, and carry on if you do: check what you already did before doing any of it again.`;
  const theirLine = theirs.length === 0 ? "" : ` For ${marks(theirs)}, another person's ask, open a paragraph with ${theirs.length === 1 ? "its marker" : "each marker"} and only say where it stands: don't act on it in this turn, which isn't theirs.`;
  return `\n\n(This came with Send Now while your turn held ${listed(named)}, which no reply had answered yet: your work on ${one ? "it" : "them"} may have stopped here. Answer this message first, opening your answer with [${sent.messageId}].${ownLine}${theirLine})`;
}

/**
 * The messages the Send Now message's run is bound to (./requester.ts `bindSend`): it alone, or with another person's
 * message it carries, so the turn speaks for no single person and nothing it starts is the sender's (no order opens on
 * their authority). A carry of the sender's own messages keeps the sender's.
 */
export const inputOf = (held: ChatMessage[], sent: ChatMessage): ChatMessage[] => [sent, ...held.filter((m) => another(m, sent.person))];

/**
 * `inputOf`'s origin for the Send Now run, the other person's messages it binds kept as `carried` too: bound for whose
 * turn it is alone, they never went into its turn as asks, so its failure accounts for none (./unanswered.ts `failedTurns`).
 */
export function sendNowOrigin(r: ProjectRef, held: ChatMessage[], sent: ChatMessage): Origin {
  const input = inputOf(held, sent);
  const origin = chatOrigin(r, input);
  return origin.kind === "chat" && input.length > 1 ? { ...origin, carried: input.slice(1).map((m) => m.messageId) } : origin;
}

/**
 * The chat's line for `held`, a message the turn held when `sendNow` came with Send Now, that no reply has named since:
 * what is known, no more (its work may or may not have run), and whose it is (yours, or the writer's by name).
 */
export const interruptedLine = (held: ChatMessage, sendNow: ChatMessage) =>
  `No reply has confirmed what became of ${another(held, sendNow.person) ? `${writerOf(held)}'s message` : "your message"} "${answerQuote(held)}" after "${answerQuote(sendNow)}" was sent with Send Now. Some of its work may already have run, so check what was done before asking for it again.`;

/** Keeps `ids` on the Send Now message as the ones its delivery found its turn holding unanswered (no announce: a field the apps don't show). */
export async function keepInterrupted(tx: Tx, message: ChatMessage, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx`update chat_messages set data = jsonb_set(data, '{interrupted}', ${ids}::jsonb) where n = ${nOf(message.messageId)}`;
}

/**
 * At a completed turn of the project's lead, its replies landed: when the lead is idle and the person's latest message
 * is answered, or its own wait is over with no answer, every message a Send Now message kept as interrupted that no reply has named since is said, in one notice, once, to
 * have no confirmed answer; the ids are then taken off. Every Send Now message still keeping ids is read, not only
 * the latest: one answered mid-turn, while a later message (C) kept the lead working, is read at C's end.
 */
export async function interruptedLines(tx: Tx, clock: Clock, r: ProjectRef, working: boolean): Promise<void> {
  if (working) return;
  const [last] = await tx<{ seq: string; held: string; id: string }[]>`select seq, held, data ->> 'messageId' as id from chat_messages
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and data ->> 'author' = 'human' and data -> 'history' is null
    order by seq desc limit 1`;
  if (!last || Number(last.held) !== 0) return;
  const [answered] = await tx`select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and seq > ${last.seq} and data ->> 'author' = 'lead' and data -> 'history' is null and ${answers(tx, last.id)} limit 1`;
  // Or its own wait is over with no answer: the line saying so (./unanswered.ts, `unanswered:<id>`) is no answer, but
  // nothing more comes for it, so nothing later would say what became of the ones it pushed aside.
  const [exhausted] = answered ? [undefined] : await tx<{ label: string; text: string | null }[]>`select label, data ->> 'text' as text from chat_activity
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and source = ${`unanswered:${last.id}`} limit 1`;
  if (!answered && !exhausted) return;
  const keeping = await tx<{ seq: string; data: Interrupted }[]>`select seq, data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and seq <= ${last.seq} and held = 0 and data ->> 'author' = 'human' and data -> 'history' is null
    and jsonb_typeof(data -> 'interrupted') = 'array' order by seq`;
  const open: { id: string; held: ChatMessage; sendNow: ChatMessage }[] = [];
  for (const b of keeping) {
    for (const id of b.data.interrupted ?? []) {
      const [named] = await tx`select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
        and seq > ${b.seq} and data ->> 'author' = 'lead' and data -> 'history' is null and ${answering(tx)} and data -> 'addressed' ? ${id} limit 1`;
      // Kept by more than one Send Now down a chain: named once, by the first that kept it.
      if (named || open.some((o) => o.id === id)) continue;
      const [held] = await tx<{ data: ChatMessage }[]>`select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and n = ${nOf(id)}`;
      if (held) open.push({ id, held: held.data, sendNow: b.data });
    }
    await tx`update chat_messages set data = data - 'interrupted' where n = ${nOf(b.data.messageId)}`;
  }
  if (open.length === 0) return;
  // One wait-ending warning, as the no-reply line is: the chat shows only the newest when read again, until the next
  // message, so it names every message still unaccounted for, and the latest message's own no-reply line before them.
  const lines = open.map((o) => interruptedLine(o.held, o.sendNow));
  const text = [...(exhausted ? [exhausted.text ?? exhausted.label] : []), ...lines].join("\n\n");
  const label = noticeLabel(exhausted?.label, open, text);
  await recordActivity(tx, clock, r, { kind: "lead", tone: "warning", label, text, source: `interrupted:${open.map((o) => o.id).join(",")}`, endsWait: true });
}

/** recordActivity's clip of a label (../chat/activity.ts LABEL_MAX): the chat read again shows the label alone. */
const LABEL_ROOM = 400;
/** How long each quote in a notice may be, longest first, until every message named fits. */
const QUOTE_ROOM = [120, 60, 30, 16];
/** The least of the latest message's own no-reply line a notice keeps before it shortens a quote. */
const HEAD_ROOM = 120;

/** The messages a short notice names (one beside the latest's own no-reply line, or several), each quote at most `room` long. */
const named = (open: { held: ChatMessage; sendNow: ChatMessage }[], room: number) =>
  open.map((o) => `${another(o.held, o.sendNow.person) ? `${writerOf(o.held)}'s message` : "your message"} "${clipLabel(answerQuote(o.held), room)}"`).join(", ");

/**
 * The notice's label, which is all the chat shows of it when read again, clipped at LABEL_ROOM: every message set aside
 * is named in it: the latest message's own no-reply line (`head`) is shortened first, down to HEAD_ROOM, then each
 * quote; with too many to quote, it says how many. The activity's text keeps every whole line.
 */
function noticeLabel(head: string | undefined, open: { held: ChatMessage; sendNow: ChatMessage }[], text: string): string {
  if (head === undefined && open.length === 1 && text.length <= LABEL_ROOM) return text;
  const tailOf = (room: number) => head !== undefined ? `No reply has confirmed what became of ${named(open, room)} either, set aside with Send Now.`
    : `No reply has confirmed what became of ${named(open, room)} after Send Now. Some of that work may already have run, so check what was done before asking for it again.`;
  const join = (tail: string) => (head === undefined ? tail : `${head} ${tail}`);
  // The no-reply line gives way first, down to HEAD_ROOM; then the quotes; past that, a count names them all.
  for (const room of QUOTE_ROOM) {
    const tail = tailOf(room);
    if (join(tail).length <= LABEL_ROOM) return join(tail);
    if (head !== undefined && tail.length <= LABEL_ROOM - HEAD_ROOM - 1) return `${clipLabel(head, LABEL_ROOM - tail.length - 1)} ${tail}`;
  }
  const tail = `No reply has confirmed what became of ${open.length} messages set aside with Send Now. Some of that work may already have run, so check what was done before asking for any of it again.`;
  return head === undefined ? tail : `${clipLabel(head, LABEL_ROOM - tail.length - 1)} ${tail}`;
}

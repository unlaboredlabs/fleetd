// A project's chat (the hub's hub/chat/index.ts): its messages in order, deduped by request and
// source, announced as `chat.message`, the needs-you state (`chat.waiting`) and the nudges.
//
// What the hub keeps in memory or leans on, and what does here:
// - One SQLite writer, and one history read per project at a time. Here every write of a chat first locks the
//   project's `chat_projects` row (made by the history read, `ensure`), so a project's messages are numbered one after
//   another whichever instances write them, and the history is read once.
// - What `chat.waiting` last said per project, so it fires only on a change: a row (`chat_said`). When it turns to
//   waiting on the person, `whenWaits` hears it too.
// - The agent keys' messages of the last minute: counted from the messages themselves.
// - Nudges waiting for a reply not in the chat yet, and the streamed text of a reply: the lead's (the leads area), so
//   neither is here. `finish` and `add` are what it lands a reply with.
//
// The needs-you rule, the canonical message and the chat's limits are the package's (hub/chat/rules). A message reads
// with the hub's key order.
import type {
  ChatPart,
  ChatDelivery,
  ChatItem,
  ChatMessage,
  ChatNudge,
  ChatNudgeCleared,
  ChatOpenItem,
  ChatOpenNudge,
  ChatReplyTo,
  HumanRequest,
  MachineId,
  MemoryRefreshed,
  ProjectChatState,
  ProjectRef,
  RememberedItem,
  SetupChanged,
} from "fleetd/contracts";
import { type ConnectAsk, connectAsk } from "fleetd/contracts/connect";
import { closedCommand } from "fleetd/hub/approvals/outcome";
import { type KeptRow, keptRows } from "../kept_rows.ts";
import { closedIds, unmarkedStored } from "fleetd/hub/chat/answers";
import { parts as partsOf } from "fleetd/hub/chat/parts";
import {
  AGENT_PER_MINUTE,
  asksOver,
  ATTACHMENTS_MAX,
  CHAT_NUDGES_MAX,
  CHAT_OPEN_ITEMS_MAX,
  CHAT_PAGE_MAX,
  CHAT_TEXT_MAX,
  EVENT_MESSAGE_MAX,
  itemOpen,
  jsTake,
  MERGE_READY_SOURCE,
  greeting,
  mayAsk,
  mergeAskOver,
  type NewMessage,
  nudgeWaiting,
  offersConnect,
  openQuestions,
  PENDING_MS,
  parse,
  postedByHub,
  putAway,
  serialize,
  waiters,
  waitingIn,
  waitingQuestions,
  waitsFor as waitsForPeople,
} from "fleetd/hub/chat/rules";
import { wroteHere } from "fleetd/apps/chat_unseen";
import { statusShown } from "fleetd/hub/chat/status_line";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { admins, heldLines } from "../artifacts/memory_lines.ts";
import { append, type Caller, eventsFirst, failure, projectExists, together, type Tx } from "../area.ts";
import { forEveryBot } from "../hidden.ts";
import {
  activityById,
  type ChatWaitNotice,
  clipLabel,
  emitActivityEvent,
  isChatVisible,
  personRemovedWake,
  recordActivity,
  rememberedActivities,
  updateActivity,
  type WaitEnded,
  waitEndedMany,
  waitEndedOf,
} from "./activity.ts";
import { privateMemory } from "./memory_events.ts";
import { keepWords, newChat } from "./find.ts";
import type { Attachments } from "./ports.ts";
import { toMerge } from "../train/records.ts";
import { type RowStop, stoppedAgents, stopWords } from "../vault/account_stop.ts";
import { type Addressed, owner, quoteLeftovers, requestFor, stamp } from "./whom.ts";

export { AGENT_PER_MINUTE, type NewMessage, PENDING_MS };

/**
 * Whether a reply from `author` (a person `personId`) may quote `replied`: a lead message, or the person's own (the
 * hub's chat/flow.ts `repliedIn`). Another person's message, or anyone's from an agent, quotes nothing.
 */
export const answerable = (replied: ChatMessage, author: ChatMessage["author"], personId: string | undefined): boolean =>
  replied.author === "lead" || (author === "human" && replied.author === "human" && personId !== undefined && replied.person?.personId === personId);

/**
 * The message in the hub's field order, absent fields left out (jsonb keeps its own order). The ids a lead reply names
 * as the ones it answers (`addressed`, ./whom.ts) stay, even with a fleetd whose `serialize` doesn't know them yet: the
 * service's own unanswered checks (../leads/unanswered.ts) read them from the stored row.
 */
function canonical(m: ChatMessage): ChatMessage {
  const out = parse(serialize(m)) as Addressed;
  const addressed = (m as Addressed).addressed;
  if (out.addressed === undefined && Array.isArray(addressed)) out.addressed = addressed;
  // So do the ids a Send Now message found its turn holding unanswered (../leads/interrupted.ts).
  const interrupted = (m as Addressed & { interrupted?: string[] }).interrupted;
  if (Array.isArray(interrupted)) (out as Addressed & { interrupted?: string[] }).interrupted = interrupted;
  // And the failed lead run a person's message is marked "Not answered" by (`setTurnFailed`).
  const turnFailed = (m as TurnFailed).turnFailed;
  if (typeof turnFailed === "string") (out as TurnFailed).turnFailed = turnFailed;
  return out;
}

const nOf = (id: string): number | undefined => (/^m[1-9][0-9]{0,15}$/.test(id) ? Number(id.slice(1)) : undefined);

/**
 * A stored message as it is read: canonical, and with no order tag. A row tagged while the chat had tags (gone since;
 * `about` on the message or on its bubbles) reads as a plain message.
 */
function plain(data: ChatMessage): ChatMessage {
  const m = canonical(data) as ChatMessage & { about?: unknown };
  delete m.about;
  for (const p of (m.parts ?? []) as (NonNullable<ChatMessage["parts"]>[number] & { about?: unknown })[]) delete p.about;
  return unmarkedStored(m);
}

type Row = { data: ChatMessage };
const read = (rows: Row[]) => rows.map((r) => plain(r.data));
/** `read`, for the history a person reads: a leftover `[m12]` takes the quote a reply posted now would (quoteLeftovers). */
const readQuoted = async (tx: Tx, rows: Row[]) => {
  await quoteLeftovers(tx, rows.map((r) => r.data));
  return read(rows);
};

/** The project's chat is read in, and its row locked until the transaction ends: its writes go one at a time. */
export async function lock(tx: Tx, r: ProjectRef): Promise<void> {
  await tx`select 1 from chat_projects where machine_id = ${r.machineId} and project_id = ${r.projectId} for update`;
}

/**
 * Reads the project's past into its chat once (`entries`, in time order), then marks it read; either way the
 * project's chat is locked for the rest of the transaction.
 */
export async function ensure(tx: Tx, clock: Clock, r: ProjectRef, entries: () => Promise<NewMessage[]>): Promise<void> {
  // The team's events counter before the chat (`eventsFirst`): a chat's writers announce what they wrote, and the
  // stream holds the chat after events of its own. Both leave together in one round trip; the upsert locks the row.
  const [, [row]] = await together(
    eventsFirst(tx),
    tx<{ made: boolean }[]>`
      insert into chat_projects (machine_id, project_id, history_ms) values (${r.machineId}, ${r.projectId}, ${clock.now()})
      on conflict (team_id, machine_id, project_id) do update set history_ms = chat_projects.history_ms
      returning (xmax = 0) as made`,
  );
  if (!row?.made) return;
  await newChat(tx, r);
  const list = [...(await entries())].sort((a, b) => (a.createdMs ?? 0) - (b.createdMs ?? 0));
  for (const e of list) await insert(tx, clock, r, e, undefined);
}

/** Adds a message without announcing it; the same request or source returns the stored one. The chat is `ensure`d. */
async function insert(tx: Tx, clock: Clock, r: ProjectRef, n: NewMessage, attachments: Attachments | undefined): Promise<{ message: ChatMessage; created: boolean }> {
  const [existing] = await tx<Row[]>`select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and ((${n.request ?? null}::text is not null and request = ${n.request ?? null}) or (${n.source ?? null}::text is not null and source = ${n.source ?? null}))`;
  if (existing) return { message: plain(existing.data), created: false };
  const createdMs = n.createdMs ?? clock.now();
  const [row] = await tx<{ n: string; seq: string }[]>`
    insert into chat_messages (machine_id, project_id, seq, created_ms, request, source, held, may_ask, data)
    select ${r.machineId}, ${r.projectId}, coalesce(max(seq), 0) + 1, ${createdMs}, ${n.request ?? null}, ${n.source ?? null}, ${n.held ? 1 : 0}, ${n.author === "lead" ? 1 : 0}, '{}'::jsonb
    from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    returning n, seq`;
  const author = n.author ?? "system";
  const text = jsTake(n.text ?? "", CHAT_TEXT_MAX);
  const message: ChatMessage = {
    messageId: `m${row?.n}`,
    projectRef: { machineId: r.machineId, projectId: r.projectId },
    seq: Number(row?.seq),
    author,
    text,
    attachments: (n.attachments ?? []).slice(0, ATTACHMENTS_MAX),
    createdAt: isoMs(createdMs),
    state: n.streaming ? "streaming" : "final",
  };
  if (n.request) message.clientRequestId = n.request;
  if (n.delivery !== undefined) message.delivery = n.delivery;
  if (n.by !== undefined) {
    const by = [...n.by].slice(0, 120).join("");
    if (by.length > 0 && !/[\r\n]/.test(by)) message.by = by;
  }
  if (n.person !== undefined) message.person = n.person;
  if (n.lead !== undefined) message.lead = n.lead;
  if (n.mentions !== undefined && n.mentions.length > 0) message.mentions = n.mentions;
  if (n.mentionFrom !== undefined) message.mentionFrom = n.mentionFrom;
  if (n.client !== undefined) message.client = n.client;
  if (n.replyTo !== undefined) message.replyTo = n.replyTo;
  if (n.inbox) message.inbox = true;
  if (n.item !== undefined) message.item = n.item;
  if (n.history !== undefined) message.history = n.history;
  if (n.remembered !== undefined) message.remembered = n.remembered;
  if (n.endsWait === true) message.endsWait = true;
  if (n.stop) message.stop = true;
  if (n.memoryRefreshed !== undefined) message.memoryRefreshed = n.memoryRefreshed;
  if (n.setupChanged !== undefined) message.setupChanged = n.setupChanged;
  if (n.worktreesKept !== undefined) message.worktreesKept = n.worktreesKept;
  if (n.skillSaved !== undefined) message.skillSaved = n.skillSaved;
  if (n.artifact !== undefined) message.artifact = n.artifact;
  if (n.vaultImport !== undefined) message.vaultImport = n.vaultImport;
  if (n.skills && n.skills.length > 0) message.skills = n.skills;
  if (n.chips?.length) message.chips = n.chips;
  if (n.for !== undefined) message.for = n.for;
  if (author === "lead" && !n.streaming && attachments) {
    const parts = await attachments.show(tx, r, partsOf(text));
    if (parts) message.parts = parts;
  }
  // Whom a lead's final message is for, and what it answers (./whom.ts).
  await stamp(tx, clock, message);
  // One fleetd posted itself (a check-in's offer, a change ready to merge) answers none of the person's messages.
  if (author === "lead" && postedByHub(n.source)) (message as Addressed).addressed = [];
  // Its own nudge, or one the lead made before the chat had it.
  let reason = n.nudge;
  if (n.source !== undefined) {
    // A lead's message (`lead:<thread>:<message>`) takes its own nudge, else its turn's, waiting on its thread.
    // A mid-turn reply (`lead:<thread>:reply:…`, ../leads/reply.ts) takes only its own: the turn's is its last text's.
    const turn = n.source.startsWith("lead:") && !/^lead:[^:]+:reply:/.test(n.source) ? n.source.slice(0, n.source.indexOf(":", 5) + 1) : n.source;
    const pending = await tx<{ source: string; reason: string; at_ms: string }[]>`delete from chat_pending_nudges where source in (${n.source}, ${turn}) returning source, reason, at_ms`;
    // A turn's nudge waits as long as the turn runs (src/leads/mirror.ts drops it as the turn ends); another, PENDING_MS.
    const fresh = pending.sort((a, b) => (a.source === n.source ? -1 : b.source === n.source ? 1 : 0)).find((p) => p.source.endsWith(":") || clock.now() - Number(p.at_ms) < PENDING_MS);
    if (reason === undefined && fresh) reason = fresh.reason;
  }
  if (reason !== undefined) {
    message.nudge = await makeRoom(tx, clock, message, reason);
    message.updatedAt = isoMs(clock.now());
  }
  await put(tx, message);
  if (author === "human" && message.replyTo) await settled(tx, r, message.replyTo.messageId);
  // chat.message already tells the sender's other devices. Streaming updates never come through insert.
  if (message.person && wroteHere(message, message.person.personId)) {
    await tx`insert into chat_reads (person_id, machine_id, project_id, seq)
      values (${message.person.personId}, ${r.machineId}, ${r.projectId}, ${message.seq})
      on conflict (team_id, person_id, machine_id, project_id) do update set seq = excluded.seq, unread = 0
        where excluded.seq > chat_reads.seq`;
  }
  return { message: canonical(message), created: true };
}

/** Writes `message` with its words for the search (./find.ts). Its `may_ask` (./inbox.ts) falls to 0 once it asks nothing, and never rises again. */
async function put(tx: Tx, message: ChatMessage): Promise<void> {
  const n = nOf(message.messageId) ?? 0;
  const m = canonical(message);
  await together(tx`update chat_messages set data = ${m}::jsonb, may_ask = case when ${mayAsk(m)} then may_ask else 0 end where n = ${n}`, keepWords(tx, n, m));
}

/** Adds a message and announces it. The same request or source returns the stored message, announced once. */
export async function add(
  tx: Tx,
  clock: Clock,
  r: ProjectRef,
  n: NewMessage,
  attachments?: Attachments,
  options?: { locked?: boolean; projectTitle?: string | null },
): Promise<{ message: ChatMessage; created: boolean }> {
  if (!options?.locked) await lock(tx, r);
  const added = await insert(tx, clock, r, n, attachments);
  if (added.created) {
    await takenBack(tx, clock, added.message, n.text ?? "");
    await announce(tx, clock, added.message, options?.projectTitle);
    await mirrorMentionReply(tx, clock, added.message);
  }
  return added;
}

/**
 * A person who deleted their account (../people/store.ts `anonymise`) is `to` in the lines their Stops kept, in the
 * statuses that said the same, and in the events of both. A status holds the name alone: with somebody else here called
 * so (`shared`), it stays.
 */
export async function forgetStops(tx: Tx, personId: string, name: string, to: string, shared: boolean): Promise<void> {
  const said = [" stopped ", " pressed Stop, "];
  const rows = await tx<{ data: ChatMessage }[]>`select data from chat_messages where data @> ${{ author: "system", stop: true, person: { personId } }}::jsonb`;
  for (const { data } of rows) if (said.some((s) => data.text.startsWith(name + s))) await put(tx, { ...data, text: to + data.text.slice(name.length) });
  for (const s of said) {
    const [was, is] = [name, to].map((who) => JSON.stringify(who + s).slice(0, -1)) as [string, string];
    await tx`update events set data = replace(data::text, ${was}, ${is})::jsonb where type = 'chat.message' and data #> '{data,message,stop}' = 'true' and data #>> '{data,message,person,personId}' = ${personId}`;
    if (shared) continue;
    await tx`update events set data = replace(data::text, ${was}, ${is})::jsonb where type = 'chat.activity' and data #>> '{data,kind}' in ('stop', 'lead') and strpos(data::text, ${was}) > 0`;
    await tx`update chat_activity set label = replace(label, ${name + s}, ${to + s}), data = replace(data::text, ${was}, ${is})::jsonb where kind in ('stop', 'lead') and strpos(data::text, ${was}) > 0`;
  }
}

/** A message by its id (`m<n>`), of any project of the team (checking `chat_messages`, then `chat_activity`). */
export async function byId(tx: Tx, id: string): Promise<ChatMessage | undefined> {
  const n = nOf(id);
  if (n === undefined) return undefined;
  const found = read(await tx<Row[]>`select data from chat_messages where n = ${n}`)[0];
  return found ?? (await activityById(tx, id));
}

export async function byRequest(tx: Tx, r: ProjectRef, request: string): Promise<ChatMessage | undefined> {
  return read(await tx<Row[]>`select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and request = ${request}`)[0];
}

/**
 * What `caller` already sent here as `clientRequestId`. With `again` (chat_send's: a resend whose earlier call may have
 * been delivered), a person's also under their own keys that ended, as signing in again gave them a new one. A key
 * still in use is never looked under: a client that counts its ids starts over with each key.
 */
export async function bySender(tx: Tx, r: ProjectRef, caller: Pick<Caller, "keyId" | "kind" | "person">, clientRequestId: string, again: boolean | undefined): Promise<ChatMessage | undefined> {
  const own = await byRequest(tx, r, `${caller.keyId}:${clientRequestId}`);
  if (own || again !== true || caller.kind !== "human" || !caller.person) return own;
  return read(await tx<Row[]>`select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and request = any(array(select key_id || ':' || ${clientRequestId} from agent_keys where person_id = ${caller.person.personId} and kind = 'human' and revoked_ms is not null))`)[0];
}

export async function bySource(tx: Tx, r: ProjectRef, source: string): Promise<ChatMessage | undefined> {
  return read(await tx<Row[]>`select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and source = ${source}`)[0];
}

/** The newest message at `seq` of the project's chat (push reads a lead's message too big for its event). */
export async function messageAt(tx: Tx, r: ProjectRef, seq: number): Promise<ChatMessage | undefined> {
  return read(await tx<Row[]>`select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq = ${seq}`)[0];
}

/** Changes the stored message `id` in place, read and written under its row's lock; the message as written, when `f` changed it. */
export async function update(tx: Tx, id: string, f: (m: ChatMessage) => boolean): Promise<ChatMessage | undefined> {
  const n = nOf(id);
  if (n === undefined) return undefined;
  const [row] = await tx<Row[]>`select data from chat_messages where n = ${n} for update`;
  if (!row) return undefined;
  // A reply an older fleetd saved with an opening id left in gets its quote before the write cuts the id for good.
  await quoteLeftovers(tx, [row.data]);
  const message = plain(row.data);
  if (!f(message)) return undefined;
  await put(tx, message);
  return canonical(message);
}

export async function isHeld(tx: Tx, message: ChatMessage, lock = false): Promise<boolean> {
  const [row] = await tx<{ held: string }[]>`select held from chat_messages where n = ${nOf(message.messageId) ?? 0} ${lock ? tx`for update` : tx``}`;
  return Number(row?.held ?? 0) === 1;
}

/** A message still held for the lead, or handed on (optionally to a specific run). */
export async function setHeld(tx: Tx, message: ChatMessage, held: boolean, deliveryRunId?: string): Promise<void> {
  await tx`update chat_messages set held = ${held ? 1 : 0}, delivery_run_id = ${deliveryRunId ?? null} where n = ${nOf(message.messageId) ?? 0}`;
}

/** The project's held messages, oldest first. */
export async function held(tx: Tx, r: ProjectRef): Promise<ChatMessage[]> {
  return read(await tx<Row[]>`select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and held = 1 order by seq`);
}

/**
 * A final lead reply that names no message, written while the person's newest messages still waited as inputs of their
 * own (../leads/mirror.ts `unreached`): it answers what the person last said that reached the lead (`addressed`, ./whom.ts),
 * or none, announced again.
 */
export async function setAddressed(tx: Tx, clock: Clock, message: ChatMessage, addressed: string[]): Promise<void> {
  const out = await update(tx, message.messageId, (m) => {
    if ((m as Addressed).addressed !== undefined) return false;
    (m as Addressed).addressed = addressed;
    m.updatedAt = isoMs(Math.max(clock.now(), (parseMs(m.updatedAt ?? m.createdAt) ?? 0) + 1));
    return true;
  });
  if (out) await announce(tx, clock, out);
}

/** A person's message with the lead run that failed before it replied to it (the hub's `ChatMessage.turnFailed`). */
export type TurnFailed = ChatMessage & { turnFailed?: string };

/**
 * Marks a person's message `id` as one lead run `run`, which failed before it replied, accounted for
 * (../leads/unanswered.ts `markNotAnswered`): the apps show it "Not answered" until a later lead reply names it. Kept
 * on the message, so a newer message or a reopen keeps it; set once, announced.
 */
export async function setTurnFailed(tx: Tx, clock: Clock, id: string, run: string): Promise<void> {
  const out = await update(tx, id, (m) => {
    if (m.author !== "human" || (m as TurnFailed).turnFailed !== undefined) return false;
    (m as TurnFailed).turnFailed = run;
    m.updatedAt = isoMs(Math.max(clock.now(), (parseMs(m.updatedAt ?? m.createdAt) ?? 0) + 1));
    return true;
  });
  if (out) await announce(tx, clock, out);
}

/**
 * A person's message whose presser's Stop ended it (the hub's `ChatMessage.turnStopped`): it waits on the lead no more,
 * and no turn's end asks about it.
 */
export async function setTurnStopped(tx: Tx, clock: Clock, id: string): Promise<void> {
  const out = await update(tx, id, (m) => {
    if (m.author !== "human" || m.turnStopped) return false;
    m.turnStopped = true;
    delete m.waitingOn;
    delete m.payerWait;
    m.updatedAt = isoMs(Math.max(clock.now(), (parseMs(m.updatedAt ?? m.createdAt) ?? 0) + 1));
    return true;
  });
  if (out) await announce(tx, clock, out);
}

export async function reminderWait(tx: Tx, clock: Clock, id: string, reason?: string): Promise<void> {
  const out = await update(tx, id, message => {
    if (message.author !== "human" || message.delivery === "queued" || message.payerWait === reason) return false;
    if (reason === undefined) delete message.payerWait;
    else message.payerWait = reason;
    message.updatedAt = isoMs(Math.max(clock.now(), (parseMs(message.updatedAt ?? message.createdAt) ?? 0) + 1));
    return true;
  });
  if (out) await announce(tx, clock, out);
}

/**
 * How a held message went in, in place, stamped after its first copy even within the same millisecond: the apps
 * keep the copy with the later stamp.
 */
export async function setDelivery(tx: Tx, clock: Clock, message: ChatMessage, delivery: ChatDelivery, payerWait?: string): Promise<ChatMessage> {
  const out = await update(tx, message.messageId, (m) => {
    if (delivery === "queued" && message.delivery === "queued" && m.delivery !== "queued") return false;
    if (m.delivery === delivery && m.payerWait === payerWait) return false;
    const before = parseMs(m.updatedAt ?? m.createdAt) ?? 0;
    m.delivery = delivery;
    if (payerWait === undefined) delete m.payerWait;
    else m.payerWait = payerWait;
    if (delivery === "unconfirmed") delete m.waitingOn;
    m.updatedAt = isoMs(Math.max(clock.now(), before + 1));
    return true;
  });
  if (!out) return message;
  await announce(tx, clock, out);
  return out;
}

/**
 * The machine a person's message waits on to come back online (`ChatMessage.waitingOn`, the hub's `setWaitingOn`), or
 * none, in place: stamped after its last copy as setDelivery is, so the apps keep this one.
 */
export async function setWaitingOn(tx: Tx, clock: Clock, message: ChatMessage, machineId: MachineId | undefined): Promise<ChatMessage> {
  const out = await update(tx, message.messageId, (m) => {
    if (m.waitingOn === machineId || (machineId !== undefined && m.delivery === "unconfirmed")) return false;
    const before = parseMs(m.updatedAt ?? m.createdAt) ?? 0;
    if (machineId === undefined) delete m.waitingOn;
    else m.waitingOn = machineId;
    m.updatedAt = isoMs(Math.max(clock.now(), before + 1));
    return true;
  });
  if (!out) return message;
  await announce(tx, clock, out);
  return out;
}

/** A remembered line's new state, in place, announced to Activity (memory_undo, memory_hold_answer). */
export async function setRemembered(tx: Tx, clock: Clock, message: ChatMessage, remembered: RememberedItem, text?: string): Promise<ChatMessage> {
  const wasHeld = message.remembered?.hold === "waiting";
  const at = clock.now();
  const atClock: Clock = { now: () => at };
  const apply = (m: ChatMessage) => {
    m.remembered = remembered;
    // Its words change with it once a held line is kept or not.
    if (text !== undefined) m.text = text;
    m.updatedAt = isoMs(at);
    return true;
  };
  const label =
    remembered.undone === true
      ? remembered.forgotten === true
        ? "Restored forgotten memory"
        : "Undid memory change"
      : remembered.hold === "kept"
        ? "Memory change kept"
        : remembered.hold === "dropped"
          ? "Memory change not kept"
          : "Memory updated";
  const act = await updateActivity(tx, message.messageId, apply);
  if (act) {
    if (privateMemory(act)) return act;
    await emitActivityEvent(tx, atClock, act.projectRef, {
      projectRef: act.projectRef,
      label,
      detail: act.text,
      kind: "memory",
      memoryId: act.messageId,
      ...(remembered.undone === true ? { undone: true } : {}),
    });
    return act;
  }
  const out = await update(tx, message.messageId, apply);
  if (!out) return message;
  if (privateMemory(out)) return out;
  // A held memory card transitioning off "waiting" announces chat.message so live clients hide it immediately.
  // Both events share `atClock` so events_list deduplicates the shadow chat.message against its chat.activity event.
  if (wasHeld) await announce(tx, atClock, out);
  await emitActivityEvent(tx, atClock, out.projectRef, {
    projectRef: out.projectRef,
    label,
    detail: out.text,
    kind: "memory",
    memoryId: out.messageId,
    ...(remembered.undone === true ? { undone: true } : {}),
  });
  return out;
}

/** A "Memory refreshed" line's changes, in place, as Undo marks them. */
export async function setMemoryRefreshed(tx: Tx, clock: Clock, message: ChatMessage, refreshed: MemoryRefreshed): Promise<ChatMessage> {
  const apply = (m: ChatMessage) => {
    m.memoryRefreshed = refreshed;
    m.updatedAt = isoMs(clock.now());
    return true;
  };
  const allUndone = refreshed.items.length > 0 && refreshed.items.every((i) => i.undone === true);
  const out = (await updateActivity(tx, message.messageId, apply)) ?? (await update(tx, message.messageId, apply));
  if (!out) return message;
  if (privateMemory(out)) return out;
  await emitActivityEvent(tx, clock, out.projectRef, {
    projectRef: out.projectRef,
    label: allUndone ? "Undid memory refresh" : "Updated memory refresh",
    ...(refreshed.total === undefined ? { detail: out.text } : {}),
    kind: "memory_refreshed",
    memoryId: out.messageId,
    ...(allUndone ? { undone: true } : {}),
  });
  return out;
}

/** A setup line's new state, in place, once a person undoes it. */
export async function setSetupChanged(tx: Tx, clock: Clock, message: ChatMessage, changed: SetupChanged): Promise<ChatMessage> {
  const apply = (m: ChatMessage) => {
    m.setupChanged = changed;
    m.updatedAt = isoMs(clock.now());
    return true;
  };
  const out = (await updateActivity(tx, message.messageId, apply)) ?? (await update(tx, message.messageId, apply));
  if (!out) return message;
  await emitActivityEvent(tx, clock, out.projectRef, {
    projectRef: out.projectRef,
    label: changed.undone === true ? "Undid setup change" : clipLabel(out.text),
    detail: out.text,
    kind: "setup",
    setupId: out.messageId,
    setupKind: changed.kind,
    ...(changed.undone === true ? { undone: true } : {}),
  });
  return out;
}

async function rewrite(tx: Tx, clock: Clock, message: ChatMessage, f: (m: ChatMessage) => void): Promise<ChatMessage> {
  const out = await update(tx, message.messageId, (m) => {
    f(m);
    m.updatedAt = isoMs(clock.now());
    return true;
  });
  if (!out) return message;
  await announce(tx, clock, out);
  return out;
}

/**
 * The newest records holding a remembered line or a nightly refresh's (chat_activity + legacy chat_messages), newest first.
 * Only what the asker sees: what was remembered is listed from the chats of whoever asks.
 */
export async function rememberedMessages(tx: Tx, r: ProjectRef | undefined, limit: number): Promise<ChatMessage[]> {
  const [recent, legacy] = await together(
    rememberedActivities(tx, r, limit),
    (r === undefined
      ? tx<Row[]>`select data from chat_messages where (data ? 'remembered' or data ? 'memoryRefreshed') order by n desc limit ${limit}`
      : tx<Row[]>`select data from chat_messages where (data ? 'remembered' or data ? 'memoryRefreshed')
          and machine_id = ${r.machineId} and project_id = ${r.projectId} order by n desc limit ${limit}`
    ).then(read),
  );
  if (legacy.length === 0) return recent;
  if (recent.length === 0) return legacy;
  return [...recent, ...legacy].sort((a, b) => (nOf(b.messageId) ?? 0) - (nOf(a.messageId) ?? 0)).slice(0, limit);
}

/** A streamed message is complete: its final text, written and announced. */
export async function finish(tx: Tx, clock: Clock, message: ChatMessage, text: string, attachments?: Attachments): Promise<ChatMessage> {
  const final = jsTake(text, CHAT_TEXT_MAX);
  const leadParts = message.author === "lead" && attachments ? await attachments.show(tx, message.projectRef, partsOf(final)) : undefined;
  // As it lands, whom it is for and what it answers (./whom.ts), which may strip its bubbles' markers.
  const draft: ChatMessage = { ...message, text: final, state: "final" };
  if (message.author === "lead") {
    if (leadParts) draft.parts = leadParts;
    else delete draft.parts;
  }
  await stamp(tx, clock, draft);
  const out =
    (await update(tx, message.messageId, (m) => {
      if (m.author === "lead") {
        if (draft.parts) m.parts = draft.parts;
        else delete m.parts;
        if (draft.for) m.for = draft.for;
        if (draft.answers) m.answers = draft.answers;
        else delete m.answers;
        const addressed = (draft as Addressed).addressed;
        if (addressed) (m as Addressed).addressed = addressed;
        else delete (m as Addressed).addressed;
      }
      m.text = draft.text;
      m.state = "final";
      m.updatedAt = isoMs(clock.now());
      return true;
    })) ?? message;
  // A stream that began before opt-in first asks its question when it finishes.
  if (mayAsk(out)) await tx`update chat_messages set may_ask = 2 where n = ${nOf(out.messageId) ?? 0} and may_ask = 1
    and exists (select 1 from people where inbox_ms > chat_messages.created_ms and removed_ms is null)`;
  await takenBack(tx, clock, out, final);
  await announce(tx, clock, out);
  await mirrorMentionReply(tx, clock, out);
  return out;
}

/**
 * When a bot's lead lands a final reply after one or more cross-bot `@mention` human messages (since its previous
 * final reply), mirror that reply back into each origin bot's chat as a quiet agent line with `mentionFrom` (the
 * hub's Chat.mirrorMentionReply). Runs under a savepoint so a mirroring failure never costs a landed reply.
 */
async function mirrorMentionReply(tx: Tx, clock: Clock, reply: ChatMessage): Promise<void> {
  if (reply.author !== "lead" || reply.state !== "final" || reply.history !== undefined || reply.item !== undefined) return;
  if (reply.text.trim() === "") return;
  await tx`savepoint mention_reply`;
  try {
    const to = reply.projectRef;
    const [prev] = await tx<{ seq: string | null }[]>`
      select max(seq) as seq from chat_messages
      where machine_id = ${to.machineId} and project_id = ${to.projectId} and seq < ${reply.seq}
        and data ->> 'author' = 'lead'
        and data -> 'history' is null
        and data -> 'item' is null
        and data ->> 'state' = 'final'`;
    const prevLeadSeq = prev?.seq == null ? 0 : Number(prev.seq);
    const pending = read(
      await tx<Row[]>`
        select data from chat_messages
        where machine_id = ${to.machineId} and project_id = ${to.projectId} and seq > ${prevLeadSeq} and seq < ${reply.seq}
          and data ->> 'author' = 'human'
          and data -> 'history' is null
          and data -> 'mentionFrom' is not null
        order by seq`,
    );
    if (pending.length === 0) {
      await tx`release savepoint mention_reply`;
      return;
    }
    const toTitle = (await title(tx, to)) ?? to.projectId;
    const seen = new Set<string>();
    for (const m of pending) {
      const origin = m.mentionFrom;
      if (!origin) continue;
      const from: ProjectRef = { machineId: origin.machineId, projectId: origin.projectId };
      if (from.machineId === to.machineId && from.projectId === to.projectId) continue;
      const k = `${from.machineId}\0${from.projectId}`;
      if (seen.has(k)) continue;
      seen.add(k);
      if (!(await projectExists(tx, from))) continue;
      // Ensure the origin chat has its lock row (its origin message already created one in normal flow).
      await tx`insert into chat_projects (machine_id, project_id, history_ms) values (${from.machineId}, ${from.projectId}, ${clock.now()}) on conflict do nothing`;
      await add(tx, clock, from, {
        author: "agent",
        by: toTitle,
        text: reply.text,
        source: `mention-reply:${to.machineId}/${to.projectId}:${reply.messageId}`,
        mentionFrom: {
          machineId: to.machineId,
          projectId: to.projectId,
          title: toTitle,
          messageId: reply.messageId,
        },
      });
    }
    await tx`release savepoint mention_reply`;
  } catch (error) {
    await tx`rollback to savepoint mention_reply`;
    console.warn(`chat: mention reply not mirrored: ${failure(error)}`);
  }
}

/**
 * An inline item (a secret to enter, a command to approve) as a lead message, or its new state in place. A new one is
 * for the person its request waits on (./whom.ts `requestFor`).
 */
export async function showItem(tx: Tx, clock: Clock, r: ProjectRef, item: ChatItem, request?: HumanRequest): Promise<ChatMessage> {
  const source = `item:${item.requestId}`;
  const text = closedCommand(item);
  const found = await bySource(tx, r, source);
  if (!found) {
    const person = request ? await requestFor(tx, clock, request) : undefined;
    return (await add(tx, clock, r, { author: "lead", ...(text ? { text } : { item }), source, ...(person ? { for: person } : {}) })).message;
  }
  if (text ? !found.item && found.text === text : JSON.stringify(found.item) === JSON.stringify(item)) return found;
  const out = await update(tx, found.messageId, (m) => {
    if (text) {
      delete m.item;
      m.text = text;
    } else m.item = item;
    m.updatedAt = isoMs(clock.now());
    return true;
  });
  if (!out) return found;
  await announce(tx, clock, out);
  return out;
}

async function title(tx: Tx, r: ProjectRef): Promise<string | undefined> {
  const [row] = await tx<{ title: string | null }[]>`select data ->> 'title' as title from projects where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  const t = row?.title ?? undefined;
  return t?.trim() ? t : undefined;
}

/**
 * Compact schema-valid inline message stub for a settled waiting card (`!isChatVisible(m)`) whose full JSON exceeds
 * `EVENT_MESSAGE_MAX`. Live clients only fetch missing messages via `chat_history`, which hides settled cards, so
 * carrying the settled state inline ensures every live client removes the answered card immediately without reload.
 */
function settledStub(m: ChatMessage): ChatMessage | undefined {
  if (isChatVisible(m)) return undefined;
  const clip = (s: string, max: number) => {
    const chars = [...s];
    return chars.length <= max ? s : `${chars.slice(0, max - 1).join("")}…`;
  };
  const base: ChatMessage = {
    messageId: m.messageId,
    projectRef: m.projectRef,
    seq: m.seq,
    author: m.author,
    text: "",
    createdAt: m.createdAt,
    state: m.state,
    ...(m.updatedAt !== undefined ? { updatedAt: m.updatedAt } : {}),
  };
  if (m.item !== undefined) {
    base.item =
      m.item.kind === "command_approval"
        ? {
            kind: "command_approval",
            requestId: m.item.requestId,
            machineId: m.item.machineId,
            state: m.item.state,
            ...(m.item.answeredAt !== undefined ? { answeredAt: m.item.answeredAt } : {}),
            ...(m.item.by !== undefined ? { by: m.item.by } : {}),
          }
        : {
            kind: "secret_request",
            requestId: m.item.requestId,
            name: m.item.name,
            sink: m.item.sink,
            text: clip(m.item.text, 200),
            state: m.item.state,
            ...(m.item.answeredAt !== undefined ? { answeredAt: m.item.answeredAt } : {}),
            ...(m.item.by !== undefined ? { by: m.item.by } : {}),
          };
    return base;
  }
  if (m.vaultImport !== undefined) {
    const first = m.vaultImport.items[0];
    base.vaultImport = {
      proposalId: m.vaultImport.proposalId,
      why: clip(m.vaultImport.why, 200),
      scope: m.vaultImport.scope,
      state: m.vaultImport.state,
      ...(m.vaultImport.answeredMs !== undefined ? { answeredMs: m.vaultImport.answeredMs } : {}),
      ...(m.vaultImport.imported !== undefined ? { imported: m.vaultImport.imported } : {}),
      items: first
        ? [{ ref: first.ref, kind: first.kind, title: clip(first.title, 80), ...(first.site !== undefined ? { site: first.site } : {}) }]
        : [],
    };
    return base;
  }
  if (m.author === "system" && m.remembered !== undefined) {
    base.remembered = {
      scope: m.remembered.scope,
      text: clip(m.remembered.text, 200),
      ...(m.remembered.hold !== undefined ? { hold: m.remembered.hold } : {}),
      ...(m.remembered.undone !== undefined ? { undone: m.remembered.undone } : {}),
      ...(m.remembered.forgotten !== undefined ? { forgotten: m.remembered.forgotten } : {}),
    };
    return base;
  }
  return undefined;
}

export async function announce(tx: Tx, clock: Clock, message: ChatMessage, knownTitle?: string | null): Promise<void> {
  if (privateMemory(message)) return;
  const r = message.projectRef;
  const norm = canonical(message);
  const full = JSON.stringify(norm);
  let inline: ChatMessage | undefined;
  if (Buffer.byteLength(full) <= EVENT_MESSAGE_MAX) {
    inline = JSON.parse(full) as ChatMessage;
  } else {
    const stub = settledStub(norm);
    if (stub !== undefined && Buffer.byteLength(JSON.stringify(stub)) <= EVENT_MESSAGE_MAX) inline = stub;
  }
  const who = { human: "You", lead: "The lead", agent: "An agent" }[message.author as string] ?? "fleetd";
  const named = knownTitle !== undefined ? (knownTitle?.trim() ? knownTitle : undefined) : await title(tx, r);
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type: "chat.message",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: named === undefined ? `${who} in a bot's chat` : `${who} in the chat of ${[...named].slice(0, 60).join("")}`,
    data: {
      projectRef: r,
      messageId: message.messageId,
      seq: message.seq,
      author: message.author,
      state: message.state,
      // Too long to carry: whose it is, for the apps to tell their own from somebody else's.
      ...(inline !== undefined ? { message: inline } : message.person !== undefined ? { personId: message.person.personId } : {}),
    },
  });
}

/**
 * As the hub's isChatVisible and the chat_messages_visible index: after an answer only a proposal with a reserved id
 * stays, and an approval that names who answered it. Of fleetd's own lines, who stopped the bot stays.
 */
export const visibleChat = (tx: Tx) => tx`(case
  when data -> 'item' is not null and data -> 'item' <> 'null'::jsonb then data #>> '{item,state}' = 'open' or (
    data #>> '{item,kind}' = 'command_approval' and data #> '{item,byPerson}' is not null) or (
    data #>> '{item,permission,preview,server}' = 'fleetd'
    and data #>> '{item,permission,preview,tool}' = 'project_propose'
    and strpos(data #>> '{item,permission,preview,input}', '"projectId":') > 0)
  when data -> 'vaultImport' is not null and data -> 'vaultImport' <> 'null'::jsonb then data #>> '{vaultImport,state}' = 'open'
  when data ->> 'stop' = 'true' then true
  when data ->> 'author' = 'system' then data #>> '{remembered,hold}' = 'waiting' and data #>> '{remembered,scope}' = 'project'
  else true
end)`;

/** A page of the chat's visible messages, oldest first, and whether more visible messages lie before and after it. */
export async function page(tx: Tx, r: ProjectRef, before: number | undefined, after: number | undefined, limit: number) {
  const lim = Math.min(Math.max(limit, 1), CHAT_PAGE_MAX);
  const big = Number.MAX_SAFE_INTEGER;
  const read_ =
    after !== undefined
      ? await tx<(Row & { seq: string })[]>`select seq, data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
          and seq > ${after} and seq < ${before ?? big}
          and ${visibleChat(tx)}
          order by seq asc limit ${lim + 1}`
      : await tx<(Row & { seq: string })[]>`select seq, data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
          and seq < ${before ?? big}
          and ${visibleChat(tx)}
          order by seq desc limit ${lim + 1}`;
  const hasExtra = read_.length > lim;
  const sliced = read_.slice(0, lim);
  const rows = after !== undefined ? sliced : sliced.reverse();
  const first = rows[0] ? Number(rows[0].seq) : undefined;
  const lastSeq = rows.length > 0 ? Number(rows[rows.length - 1]?.seq) : undefined;
  let moreBefore: boolean;
  let moreAfter: boolean;
  if (after !== undefined) {
    moreAfter = hasExtra;
    const edge = first ?? after + 1;
    const [b] = await tx<{ has: boolean }[]>`select exists (select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and seq < ${edge}
      and ${visibleChat(tx)}) as has`;
    moreBefore = b?.has ?? false;
  } else {
    moreBefore = hasExtra;
    if (before === undefined) {
      moreAfter = false;
    } else {
      const edge = lastSeq ?? before - 1;
      const [a] = await tx<{ has: boolean }[]>`select exists (select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
        and seq > ${edge}
        and ${visibleChat(tx)}) as has`;
      moreAfter = a?.has ?? false;
    }
  }
  return { messages: await readQuoted(tx, rows), moreBefore, moreAfter };
}

/** How many of the latest lead and people's messages a question for one person may still wait in (the hub's WAIT_WINDOW). */
const WAIT_WINDOW = 100;

/**
 * What a question may still wait in, oldest first (the hub's chat `asked`): since the last untargeted human message,
 * and the last WAIT_WINDOW lead and people's messages; history left out.
 */
async function asked(tx: Tx, r: ProjectRef): Promise<ChatMessage[]> {
  const tailRows = await tx<Row[]>`select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and data ->> 'author' in ('lead', 'human') and data -> 'history' is null order by seq desc limit ${WAIT_WINDOW}`;
  const tail = read(tailRows.reverse());
  const first = tail[0]?.seq;
  if (first === undefined || tail.length < WAIT_WINDOW || tail.some((message) => message.author === "human" && !message.replyTo)) return tail;
  const earlier = await tx<Row[]>`select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and seq < ${first} and seq >= (select coalesce(max(seq), 0) from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and data ->> 'author' = 'human' and data -> 'history' is null and data -> 'replyTo' is null)
    and data ->> 'author' in ('lead', 'human') and data -> 'history' is null order by seq`;
  return [...read(earlier), ...tail];
}

/** Stored message `m`'s parts once what `open`, the same message as `questions` gives it, still asks waits for no answer: what was answered before stays as it was. */
function openOver(m: ChatMessage, open: ChatMessage): ChatMessage["parts"] {
  const over = asksOver(open);
  return over && (m.parts?.map((part, i) => (over[i] === undefined || over[i] === open.parts?.[i] ? part : over[i])) ?? over);
}

type Inboxes = { readonly people: ReadonlySet<string>; readonly on: readonly { personId: string; sinceMs: number }[] };

/** The team's people who are on it now, and which of them have the inbox on (./inbox.ts), since when. */
export async function inboxes(tx: Tx): Promise<Inboxes> {
  const rows = await tx<{ person_id: string; inbox_ms: string | null }[]>`select person_id, inbox_ms from people where removed_ms is null`;
  return { people: new Set(rows.map((p) => p.person_id)), on: rows.flatMap((p) => (p.inbox_ms === null ? [] : [{ personId: p.person_id, sinceMs: Number(p.inbox_ms) }])) };
}

/**
 * The questions open for `person`, or for anyone, by the inbox's rule (the hub's `staying`): one asked since they
 * switched it on, or open for them then (`may_ask` 2), stays until it is answered, dismissed or taken back, whatever
 * else is written and however long ago it was. Nothing is read while nobody it waits on has the inbox on.
 */
export async function staying(tx: Tx, r: ProjectRef, { people, on }: Inboxes, person?: string): Promise<ChatMessage[]> {
  const theirs = person === undefined ? on : on.filter((p) => p.personId === person);
  if (theirs.length === 0) return [];
  // `may_ask > 0` stands beside each value as `chat_open_asks` says it, so the index serves a statement prepared for any.
  const rows = await tx<{ created_ms: string; may_ask: number; data: ChatMessage }[]>`
    select created_ms, may_ask, data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and may_ask > 0 and may_ask = 2
    union all select created_ms, may_ask, data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and may_ask > 0 and may_ask = 1
      and created_ms >= ${Math.min(...theirs.map((p) => p.sinceMs))}`;
  const asks = rows.flatMap((row) => {
    const m = plain(row.data);
    const who = m.for && people.has(m.for.personId) ? m.for.personId : undefined;
    return mayAsk(m) && theirs.some((p) => (who === undefined || who === p.personId) && (Number(row.may_ask) === 2 || Number(row.created_ms) >= p.sinceMs)) ? [m] : [];
  });
  if (asks.length === 0) return [];
  const [replies, first] = await together(
    repliesTo(tx, r, asks),
    // A bot's hello waits for nobody; which message is one shows in the chat's first lines.
    asks.some((m) => m.seq <= 2)
      ? tx<Row[]>`select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and data -> 'history' is null order by seq limit 20`
      : Promise.resolve([] as Row[]),
  );
  return openQuestions([...asks, ...replies].sort((a, b) => a.seq - b.seq), greeting(read(first)) ?? "");
}

/** Every message that replies to one of `asks`, by the replies' own index. */
const repliesTo = async (tx: Tx, r: ProjectRef, asks: readonly ChatMessage[]): Promise<ChatMessage[]> =>
  read(await tx<Row[]>`select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and data ? 'replyTo' and seq > ${Math.min(...asks.map((m) => m.seq))}
    and data #>> '{replyTo,messageId}' = any(string_to_array(${asks.map((m) => m.messageId).join(",")}, ','))`);

/** `open` with the questions that stay for someone, in the chat's order. */
async function withStaying(tx: Tx, r: ProjectRef, open: ChatMessage[], who: Inboxes): Promise<ChatMessage[]> {
  const stay = await staying(tx, r, who);
  return stay.length === 0 ? open : [...new Map([...open, ...stay].map((m) => [m.messageId, m])).values()].sort((a, b) => a.seq - b.seq);
}

/** The questions a dismissal or a merge can end: those of today's rule, and those that stay. */
async function waitingAll(tx: Tx, r: ProjectRef): Promise<ChatMessage[]> {
  const [messages, who] = await together(asked(tx, r), inboxes(tx));
  return await withStaying(tx, r, waitingQuestions(messages), who);
}

/** A reply answered message `id`: once nothing in it waits, no inbox's read looks at it again. Reads one row, none while nobody has the inbox on. */
async function settled(tx: Tx, r: ProjectRef, id: string): Promise<void> {
  const [m] = read(await tx<Row[]>`select data from chat_messages where n = ${nOf(id) ?? 0} and may_ask > 0
    and exists (select 1 from people where inbox_ms is not null and removed_ms is null)`);
  if (!m || m.author !== "lead" || m.state !== "final") return;
  const replies = (await repliesTo(tx, r, [m])).sort((a, b) => a.seq - b.seq);
  if (openQuestions([m, ...replies], "").length === 0) await tx`update chat_messages set may_ask = 0 where n = ${nOf(id) ?? 0}`;
}

/** The questions of `ids` stay, whenever they were asked. */
const stay = (tx: Tx, ids: readonly string[]) =>
  tx`update chat_messages set may_ask = 2 where n = any(string_to_array(${ids.map((id) => nOf(id) ?? 0).join(",")}, ',')::bigint[]) and may_ask = 1`;

/** `person` switches the inbox on: what is open for them now stays, with everything asked from now on (the hub's `openInbox`). */
export async function openInbox(tx: Tx, person: string): Promise<void> {
  const { people } = await inboxes(tx);
  const bots = await tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from projects`;
  const chats = await together(...bots.map((b) => asked(tx, { machineId: b.machine_id, projectId: b.project_id })));
  const open = chats.flatMap((messages) => openQuestions(messages)).filter(({ for: who }) => who === undefined || who.personId === person || !people.has(who.personId));
  if (open.length > 0) await stay(tx, open.map((m) => m.messageId));
}

/** Dismisses what part `part` of `message` still asks, a card or the lead's own words. The words of it, none when it no longer waits. */
export async function dismissAsk(tx: Tx, clock: Clock, message: ChatMessage, part: number, inbox = false): Promise<string[]> {
  await eventsFirst(tx);
  await lock(tx, message.projectRef);
  // Read again under the lock: another device may have dismissed it, or the service been connected, meanwhile.
  const now = await byId(tx, message.messageId);
  const own = now?.parts?.[part];
  // An offered Connect card shows its button however much was written since.
  const open = inbox || (own && offersConnect(own)) ? now : (await waitingAll(tx, message.projectRef)).find((m) => m.messageId === message.messageId);
  return open ? await dismiss(tx, clock, open, part, inbox) : [];
}

/**
 * Dismisses every question up to `through` that lights this chat's dot for `person` (anyone's, without one; the hub's
 * `dismissQuestions`). An approval, a sign-in, a secret and a held memory line stay: only their own card ends them.
 */
export async function dismissQuestions(tx: Tx, clock: Clock, r: ProjectRef, through: number, person?: string): Promise<string[]> {
  await eventsFirst(tx);
  await lock(tx, r);
  const people = await onTeam(tx);
  const theirs = ({ for: who }: ChatMessage) => who === undefined || person === undefined || who.personId === person || !people.has(who.personId);
  const words: string[] = [];
  for (const m of waitingQuestions(await asked(tx, r))) if (m.seq <= through && theirs(m)) words.push(...(await dismiss(tx, clock, m)));
  return words;
}

/** Marks what `open`, a message as `waitingQuestions` gives it, still asks (in part `only`) dismissed. The words of each. */
async function dismiss(tx: Tx, clock: Clock, open: ChatMessage, only?: number, inbox = false): Promise<string[]> {
  const { words, over } = putAway(open, only, inbox);
  if (words.length === 0) return [];
  const changed = await update(tx, open.messageId, (m) => {
    m.parts = over(m);
    m.updatedAt = isoMs(Math.max(clock.now(), (parseMs(m.updatedAt ?? m.createdAt) ?? 0) + 1));
    return true;
  });
  if (!changed) return [];
  await announce(tx, clock, changed);
  return words;
}

/**
 * The chat's asks for the Connect button of what the bot now `has` are settled, answered in words or not (the hub's
 * chat `settleConnects`); what each waited for, once.
 */
export async function closeConnects(tx: Tx, clock: Clock, r: ProjectRef, has: (ask: ConnectAsk) => boolean): Promise<ConnectAsk[]> {
  const asks = (part: ChatPart): ConnectAsk | undefined => {
    const ask = part.block?.kind === "ask" && part.dismissed !== true ? connectAsk(part.block) : undefined;
    return ask !== undefined && has(ask) ? ask : undefined;
  };
  const chat = async () => {
    const [messages, who] = await together(asked(tx, r), inboxes(tx));
    return await withStaying(tx, r, messages, who);
  };
  const open = async () => (await chat()).filter((m) => m.author === "lead" && m.state === "final" && m.parts?.some((p) => asks(p) !== undefined));
  // Read once with no lock: most bots have no such card, and a save looks at every bot's chat.
  if ((await open()).length === 0) return [];
  await eventsFirst(tx);
  await lock(tx, r);
  const got = new Map<string, ConnectAsk>();
  for (const { messageId } of await open()) {
    const settled: ConnectAsk[] = [];
    const changed = await update(tx, messageId, (m) => {
      for (const part of m.parts ?? []) {
        const ask = asks(part);
        if (ask === undefined) continue;
        settled.push(ask);
        part.connected = part.dismissed = true;
      }
      m.updatedAt = isoMs(Math.max(clock.now(), (parseMs(m.updatedAt ?? m.createdAt) ?? 0) + 1));
      return settled.length > 0;
    });
    if (!changed) continue;
    await announce(tx, clock, changed);
    for (const ask of settled) got.set(`${ask.connect} ${ask.repo?.toLowerCase() ?? ""}`, ask);
  }
  return [...got.values()];
}

/**
 * The lead's questions still open in the chat, oldest first (the hub's `questions`): what it may take back, those that
 * stay for someone among them. `inbox`: whether anyone has the inbox on.
 */
export async function questions(tx: Tx, r: ProjectRef): Promise<{ open: ChatMessage[]; inbox: boolean }> {
  const [messages, who] = await together(asked(tx, r), inboxes(tx));
  return { open: await withStaying(tx, r, openQuestions(messages), who), inbox: who.on.length > 0 };
}

/** Those of `asks` that `over` answers new parts for wait for no answer, nor for a look, and are sent out again. True when one did. */
async function closeQuestions(tx: Tx, clock: Clock, asks: ChatMessage[], over: (m: ChatMessage, open: ChatMessage) => ChatMessage["parts"]): Promise<boolean> {
  let closed = false;
  for (const open of asks) {
    const changed = await update(tx, open.messageId, (m) => {
      const parts = over(m, open);
      if (parts === undefined) return false;
      m.parts = parts;
      if (m.nudge && m.nudge.cleared === undefined) m.nudge.cleared = "expired";
      m.updatedAt = isoMs(Math.max(clock.now(), (parseMs(m.updatedAt ?? m.createdAt) ?? 0) + 1));
      return true;
    });
    if (!changed) continue;
    await announce(tx, clock, changed);
    closed = true;
  }
  return closed;
}

/**
 * The lead's own questions its message `said`, as it wrote it (`text`), takes back or answers itself (`[closes m12]`,
 * the hub's `takenBack`). One that no longer waits, or isn't the lead's, stays as it is, and the lead isn't woken.
 */
async function takenBack(tx: Tx, clock: Clock, said: ChatMessage, text: string): Promise<void> {
  if (said.author !== "lead" || said.state !== "final" || said.history !== undefined || !text.includes("[closes m")) return;
  const ids = closedIds({ text, parts: partsOf(text) });
  if (!ids.length) return;
  await closeQuestions(tx, clock, (await questions(tx, said.projectRef)).open, (m, open) => (ids.includes(m.messageId) && m.seq < said.seq ? openOver(m, open) : undefined));
  // A withdrawn question retained only by a switched-off inbox needs no chat event, but must never reappear.
  await tx`update chat_messages set may_ask = 0 where machine_id = ${said.projectRef.machineId} and project_id = ${said.projectRef.projectId}
    and seq < ${said.seq} and may_ask > 0 and data ->> 'state' = 'final' and data ->> 'author' = 'lead'
    and n = any(${tx.array(ids.map((id) => nOf(id) ?? 0), "int8")})`;
}

/** PR `number` merged or closed: what the lead still asked the person about merging it waits for no answer, nor for a look (the hub's `mergeOver`). True when something did. */
export async function mergeOver(tx: Tx, clock: Clock, r: ProjectRef, number: number, prUrl: string): Promise<boolean> {
  await eventsFirst(tx);
  await lock(tx, r);
  const [messages, who] = await together(asked(tx, r), inboxes(tx));
  const stay = await staying(tx, r, who);
  const retained = new Set(stay.map((m) => m.messageId));
  const all = new Map([...waitingQuestions(messages), ...stay].map((m) => [m.messageId, m]));
  return closeQuestions(tx, clock, [...all.values()], (m) => mergeAskOver(m, number, prUrl, retained.has(m.messageId)));
}

// Keep these in step with isWaitingChatItem and the chat_waiting_cards partial index.
const openRequestOrImport = (tx: Tx) => tx`(data #>> '{item,state}' = 'open' or data #>> '{vaultImport,state}' = 'open')`;
export const waitingCards = (tx: Tx) => tx`(${openRequestOrImport(tx)}
  or (data ->> 'author' = 'system' and data #>> '{remembered,scope}' = 'project' and data #>> '{remembered,hold}' = 'waiting'))`;

export async function waitingPage(tx: Tx, r: ProjectRef, before: number | undefined, after: number | undefined, limit: number) {
  const [messages, cards] = await together(
    asked(tx, r),
    tx<{ seq: string }[]>`select seq from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and ${waitingCards(tx)}`,
  );
  const questions = new Map(waitingQuestions(messages).map((question) => [question.seq, question.parts]));
  const waiting = [...cards.map((card) => Number(card.seq)), ...questions.keys()].sort((left, right) => left - right);
  const within = waiting.filter((seq) => (before === undefined || seq < before) && (after === undefined || seq > after));
  const selected = after === undefined ? within.slice(-limit) : within.slice(0, limit);
  const rows = selected.length === 0 ? [] : await tx<Row[]>`select data from chat_messages
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq = any(string_to_array(${selected.join(",")}, ',')::bigint[]) order by seq`;
  const first = selected[0] ?? (after === undefined ? 0 : after + 1);
  const last = selected.at(-1) ?? (before === undefined ? Number.MAX_SAFE_INTEGER : before - 1);
  const page = await readQuoted(tx, rows.filter((row) => isChatVisible(row.data)));
  for (const message of page) {
    const parts = questions.get(message.seq);
    if (!parts) continue;
    message.parts = message.parts?.map((part, index) => {
      const masked = parts[index];
      return masked?.reply === "info" && masked.start === masked.end ? masked : part;
    }) ?? parts;
  }
  return { messages: page, moreBefore: waiting.some((seq) => seq < first), moreAfter: waiting.some((seq) => seq > last) };
}

/** The team's people who are on it now, by id. */
async function onTeam(tx: Tx): Promise<Set<string>> {
  return new Set((await tx<{ person_id: string }[]>`select person_id from people where removed_ms is null`).map((p) => p.person_id));
}

/** An import's recipient lives on its proposal, not on the chat message. Look it up
 * by primary key only for open imports. */
type OpenMessage = ChatMessage & { importFor?: string | null };
const openCards = (tx: Tx, r?: ProjectRef) => tx`
  select machine_id, project_id, seq, case when data #>> '{vaultImport,state}' = 'open'
    then data || jsonb_build_object('importFor', (select v.person_id from vault_imports v
      where v.team_id = m.team_id and v.proposal_id = m.data #>> '{vaultImport,proposalId}' and v.state = 'open'))
    else data end as data
  from chat_messages m where ${openRequestOrImport(tx)}
    ${r ? tx`and machine_id = ${r.machineId} and project_id = ${r.projectId}` : tx``}`;

export function openCardRows(tx: Tx, r?: ProjectRef) {
  return tx<{ machine_id: string; project_id: string; data: OpenMessage }[]>`${openCards(tx, r)} order by seq`;
}

/** Screens have no message or badge item. Read the bots waiting on a takeover alongside
 * the cards, in one pass over browser_sessions_live. A null message denotes a screen.
 * Only what the asker sees: what waits for them, beside the bots they have. */
function openWaitRows(tx: Tx, r?: ProjectRef) {
  return tx<{ machine_id: string; project_id: string; data: OpenMessage | null }[]>`
    ${openCards(tx, r)}
    union all
    select distinct machine_id, project_id, null::bigint as seq, null::jsonb as data from browser_sessions
    where state = 'live' and data ->> 'control' = 'agent' and data ->> 'takeoverReason' is not null
      ${r ? tx`and machine_id = ${r.machineId} and project_id = ${r.projectId}` : tx``}
    order by seq`;
}

async function openItems(tx: Tx, r: ProjectRef): Promise<OpenMessage[]> {
  return (await openCardRows(tx, r)).map((row) => row.data);
}

/** A lead with no turn end kept (none yet, no lead, or one past the events' retention): idle since before any message. */
export const IDLE_SINCE_EVER = new Date(0).toISOString();

/**
 * When the lead of `l` (a `leads` row) last ended a run: its thread's newest end event's `created_ms`, by
 * `events_by_thread_id` backward, only the lead thread's own events walked however long its history. The machine is a
 * CASE, not `coalesce(l.thread_machine, l.machine_id)`: under row security only a leakproof condition is an index's,
 * and a coalesce isn't taken as one, so it stayed a filter and every run end of the lead's thread was read and sorted
 * (test/chat/lead_run_end.test.ts).
 */
export const leadRunEnd = (tx: Tx) => tx`(select e.created_ms from events e
  where e.team_id = l.team_id and e.machine_id = case when l.thread_machine is null then l.machine_id else l.thread_machine end
    and e.thread_id = l.thread_id and e.type in ('thread.completed', 'thread.failed', 'thread.interrupted')
  order by e.seq desc limit 1)`;

/**
 * When the project's lead's latest run ended, on this service's clock (its end event's `created_ms`, never the node's
 * time, which may run behind): the hub's chat flow `leadIdleAt`. The apps take a person's message from before it as one
 * a turn had, answered or not (a quiet turn); one after it, past ten minutes, as one the lead never started on.
 */
export async function leadIdleAt(tx: Tx, r: ProjectRef): Promise<string> {
  const [row] = await tx<{ created_ms: string | null }[]>`select ${leadRunEnd(tx)} as created_ms
    from leads l where l.machine_id = ${r.machineId} and l.project_id = ${r.projectId} limit 1`;
  return row?.created_ms == null ? IDLE_SINCE_EVER : new Date(Number(row.created_ms)).toISOString();
}

/**
 * Whether the project's lead's computer is asleep (a hosted lead's box off with no start under way, as its thread last
 * said: the summary's `asleep`), and so not mid-turn: the hub's chat flow `leadAsleep`.
 */
export async function leadAsleep(tx: Tx, r: ProjectRef): Promise<boolean> {
  const [row] = await tx<{ asleep: string | null; status: string | null }[]>`select t.data ->> 'asleep' as asleep, t.data ->> 'status' as status
    from leads l join threads t on t.machine_id = coalesce(l.thread_machine, l.machine_id) and t.thread_id = l.thread_id
    where l.machine_id = ${r.machineId} and l.project_id = ${r.projectId}`;
  return row?.asleep === "true" && row.status !== "running" && row.status !== "waiting";
}

/** The project's status line as its lead last wrote it (`checklist`'s `status`), whether or not a person wrote since. */
export async function statusOf(tx: Tx, r: ProjectRef): Promise<{ line: string; atMs: number } | undefined> {
  const [row] = await tx<{ line: string; at_ms: string }[]>`select line, at_ms from chat_status_lines where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return row ? { line: row.line, atMs: Number(row.at_ms) } : undefined;
}

/** Keeps `line` as the project's status line, now (a line `statusLineProblem` passed). */
export async function setStatus(tx: Tx, clock: Clock, r: ProjectRef, line: string): Promise<void> {
  await tx`insert into chat_status_lines (machine_id, project_id, line, at_ms) values (${r.machineId}, ${r.projectId}, ${line}, ${clock.now()})
    on conflict (team_id, machine_id, project_id) do update set line = excluded.line, at_ms = excluded.at_ms`;
}

/** When a person last wrote in the project's chat (history left out), in ms: the newest by the chat's index. */
export async function lastHumanMs(tx: Tx, r: ProjectRef): Promise<number | undefined> {
  const [human] = await tx<{ created_ms: string }[]>`select created_ms from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and data ->> 'author' = 'human' and data -> 'history' is null order by seq desc limit 1`;
  return human === undefined ? undefined : Number(human.created_ms);
}

/**
 * Compact projection of a chat_messages row for needs-you computation: skips full message text/parts/attachments
 * over the wire for human messages and non-question lead replies (nearly all of a chat's bytes), and avoids JSON re-serialization.
 */
type TailLightRow = {
  seq: string;
  created_ms: string;
  author: string;
  state: string | null;
  has_item: boolean;
  has_vault_import: boolean;
  /** fleetd's own word that a change is ready to merge: no reply of the lead's. */
  merge_ready: boolean;
  message_id: string | null;
  for_person_id: string | null;
  person_id: string | null;
  reply_to: ChatReplyTo | null;
  addressed: string[] | null;
  closed: ChatMessage["closed"] | null;
  candidate: ChatMessage | null;
};

type RecentLight = { seq: number; createdAt: string };

const lightColumns = (tx: Tx) => tx`seq, created_ms, data ->> 'author' as author, data ->> 'state' as state,
  (data -> 'item') is not null and data -> 'item' <> 'null'::jsonb as has_item,
  (data -> 'vaultImport') is not null and data -> 'vaultImport' <> 'null'::jsonb as has_vault_import,
  coalesce(starts_with(source, ${MERGE_READY_SOURCE}), false) as merge_ready,
  data ->> 'messageId' as message_id,
  data -> 'for' ->> 'personId' as for_person_id, data -> 'person' ->> 'personId' as person_id,
  data -> 'replyTo' as reply_to, data -> 'addressed' as addressed, data -> 'closed' as closed,
  case when data ->> 'author' = 'lead' and data ->> 'state' = 'final' and (data -> 'item') is null
    and (strpos(data ->> 'text', '?') > 0 or (data -> 'parts')::text like '%"ask"%') then data end as candidate`;

function introContext(projectRef: ProjectRef, rows: readonly TailLightRow[], intro: ChatMessage): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const row of rows) {
    if (row.message_id === intro.messageId) {
      messages.push(intro);
      continue;
    }
    if (row.has_item || row.state !== "final" || (row.author !== "human" && row.author !== "lead")) continue;
    messages.push({
      projectRef, author: row.author, text: "", state: "final",
      messageId: row.message_id!, seq: Number(row.seq), createdAt: isoMs(Number(row.created_ms)),
      ...(row.person_id && { person: { personId: row.person_id, name: "" } }),
      ...(row.for_person_id && { for: { personId: row.for_person_id, name: "" } }),
      ...(row.reply_to && { replyTo: row.reply_to }),
      ...(row.addressed && { addressed: row.addressed }),
      ...(row.closed && { closed: row.closed }),
    });
  }
  return messages.reverse();
}

/**
 * O(N) backward scan equivalent to `waiters(messages, open)` + removed-person fallback to `ownerPersonId`:
 * returns each waiting open item's and unanswered lead question's target personId (or undefined for anyone).
 */
function lightWaiters(
  projectRef: ProjectRef,
  tailDesc: readonly TailLightRow[],
  items: readonly ChatOpenItem[],
  people: ReadonlySet<string>,
  ownerPersonId: string | undefined,
): (string | undefined)[] {
  const resolveFor = (forId: string | undefined): string | undefined => {
    if (forId === undefined) return undefined;
    if (people.has(forId)) return forId;
    return ownerPersonId;
  };
  // The bot's hello, the first message of its chat, waits on no one however it is worded, unless it asks with a card or
  // asks someone by name.
  const greets = ({ candidate: m, for_person_id: who }: TailLightRow) => m?.seq === 1 && who === null && !m.parts?.some((part) => part.block?.kind === "ask");
  // cardItems keeps every recipient, even past the display limit. An import's own question
  // belongs to its card alone, whose recipient is on the proposal.
  const out = items.map((item) => item.for);
  let seenAnyHuman = false;
  let seenHumanIds: Set<string> | undefined;
  const replies = new Map<string, ChatMessage[]>();
  // Walk newest -> oldest (tailDesc is ordered seq desc) so "later human messages" are already accumulated in O(1).
  for (let i = 0; i < tailDesc.length; i++) {
    const row = tailDesc[i]!;
    if (row.author === "human") {
      const target = row.reply_to;
      if (target) {
        const group = replies.get(target.messageId) ?? [];
        group.push({
          projectRef, author: "human", replyTo: target, text: "", state: "final",
          messageId: row.message_id!, seq: Number(row.seq), createdAt: isoMs(Number(row.created_ms)),
        });
        replies.set(target.messageId, group);
        continue;
      }
      seenAnyHuman = true;
      if (row.person_id !== null) (seenHumanIds ??= new Set()).add(row.person_id);
      continue;
    }
    if (!row.candidate || row.has_vault_import || greets(row)) continue;
    const who = resolveFor(row.for_person_id ?? undefined);
    const answered = who === undefined ? seenAnyHuman : seenHumanIds?.has(who);
    if (answered) continue;
    const targeted = replies.get(row.candidate.messageId);
    const context = row.candidate.seq === 2 && row.candidate.addressed?.length === 0 && tailDesc[i + 1]?.author === "human"
      ? introContext(projectRef, tailDesc, row.candidate)
      : [row.candidate, ...(targeted?.reverse() ?? [])];
    if (waiters(context, []).length > 0) out.push(who);
  }
  return out;
}

/**
 * Turns a newest-first compact tail of up to WAIT_WINDOW lead/human non-history rows into the full newest-first list
 * (fetching earlier messages if the tail has no untargeted human message).
 */
async function resolveTailLight(
  tx: Tx,
  r: ProjectRef,
  tailDesc: TailLightRow[],
  needHumanMs: boolean,
): Promise<{ rowsDesc: TailLightRow[]; lastHumanMs: number | undefined }> {
  const latest = tailDesc.find((row) => row.author === "human");
  const humanMs = latest && Number(latest.created_ms);
  if (tailDesc.length < WAIT_WINDOW || tailDesc.some((row) => row.author === "human" && !row.reply_to)) {
    return { rowsDesc: tailDesc, lastHumanMs: humanMs };
  }
  const oldestTailSeq = Number(tailDesc[tailDesc.length - 1]?.seq ?? Number.POSITIVE_INFINITY);
  const [sinceRows, fallbackHuman] = await together(
    tx<TailLightRow[]>`
      select ${lightColumns(tx)}
      from chat_messages
      where machine_id = ${r.machineId} and project_id = ${r.projectId}
        and seq >= (select coalesce(max(seq), 0) from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
          and data ->> 'author' = 'human' and data -> 'history' is null and data -> 'replyTo' is null)
        and seq < ${oldestTailSeq}
        and data ->> 'author' in ('lead', 'human') and data -> 'history' is null
      order by seq desc`,
    needHumanMs && !latest ? lastHumanMs(tx, r) : Promise.resolve(humanMs),
  );
  return { rowsDesc: sinceRows.length === 0 ? tailDesc : [...tailDesc, ...sinceRows], lastHumanMs: fallbackHuman };
}

const orderWaitOf = (tx: Tx) => tx`coalesce((select coalesce(w.trigger ->> 'researchWait', w.trigger ->> 'payerWait') from lead_triggers w
  where w.team_id = l.team_id and w.machine_id = l.machine_id and w.project_id = l.project_id
    and (w.trigger ? 'researchWait' or jsonb_typeof(w.trigger -> 'payerWait') = 'string') order by w.n limit 1),
  (select q.send_schedule #>> '{followWait,reason}' from lead_owed o
    join queued_writes q on q.team_id = o.team_id and q.client_request_id = o.ask_request
    where o.team_id = l.team_id and o.machine_id = l.machine_id and o.project_id = l.project_id
      and q.send_schedule ? 'followWait' order by o.workstream_id limit 1))`;

/** Cards shown by the chat list and counted by the app icon. */
export function cardItems(open: OpenMessage[], people: ReadonlySet<string>, ownerPersonId: string | undefined, held: ChatMessage[], keepers: readonly string[]): ChatOpenItem[] {
  const items: ChatOpenItem[] = [];
  if (!open.length && !held.length) return items;
  const represented = new Set<string | undefined>();
  const keep = (item: ChatOpenItem) => {
    if (items.length >= CHAT_OPEN_ITEMS_MAX && represented.has(item.for)) return;
    represented.add(item.for);
    items.push(item);
  };
  for (const m of open) {
    if (m.vaultImport?.state === "open" && m.importFor) {
      keep({ messageId: m.messageId, kind: "vault_import", for: m.importFor });
      continue;
    }
    if (!m.item || !itemOpen(m.item)) continue;
    const kind = (m.item as { kind?: string }).kind === "command_approval" ? "command_approval" : "secret_request";
    const forId = m.for === undefined ? undefined : people.has(m.for.personId) ? m.for.personId : ownerPersonId;
    keep({ messageId: m.messageId, kind, ...(forId !== undefined ? { for: forId } : {}) });
  }
  for (const m of held) {
    if (m.author !== "system") continue;
    for (const a of keepers) keep({ messageId: m.messageId, kind: "memory_hold", for: a });
    if (items.length >= CHAT_OPEN_ITEMS_MAX) break; // Every held line has the same keepers.
  }
  return items;
}

/** A chat's state, with how many of the bot's changes wait for a person to merge them (absent: none). */
export type ChatState = ProjectChatState & { toMerge?: number; waitEndedNotice?: ChatWaitNotice };

/** Assembles one project's chat state from its pre-fetched rows. */
function buildState(
  r: ProjectRef,
  leadWorking: boolean,
  recent: RecentLight | undefined,
  open: OpenMessage[],
  takeover: boolean,
  nudges: ChatOpenNudge[],
  people: ReadonlySet<string>,
  ownerPersonId: string | undefined,
  tailDesc: readonly TailLightRow[],
  asleep: boolean,
  idleAt: string | undefined,
  status: { line: string; atMs: number } | undefined,
  held: ChatMessage[],
  keepers: readonly string[],
  waitEnded: WaitEnded | undefined,
  orderWait: string | null | undefined,
  merges: number | undefined,
  agents: { stop: RowStop; people: string[] } | undefined,
): ChatState {
  const items = cardItems(open, people, ownerPersonId, held, keepers);
  // Per person (the hub's `waitsOn`): a question or card waits on the one it is for.
  let waitEndedNotice: ChatWaitNotice | undefined;
  if (!leadWorking && waitEnded?.notice !== undefined) {
    const superseded = tailDesc.some((row) => {
      const id = row.message_id;
      const n = id !== null ? nOf(id) : undefined;
      if (n === undefined || n <= waitEnded.n) return false;
      if (row.author === "human") return true;
      return row.author === "lead" && row.state === "final" && !row.has_item && !row.has_vault_import && !row.merge_ready;
    });
    if (!superseded) waitEndedNotice = waitEnded.notice;
  }
  // A stop only a person can end waits on whoever can: its own person, else the workspace's owners and admins.
  let stopFor = waitEndedNotice?.stop && waitEnded?.stopFor !== undefined ? [waitEnded.stopFor] : [];
  if (!leadWorking && agents && !waitEndedNotice?.stop) {
    const { why, provider, line, at } = agents.stop;
    waitEndedNotice = { label: stopWords(agents.stop), tone: "danger", at, stop: { why, provider, line } };
    stopFor = agents.people;
  }
  stopFor = stopFor.filter((p) => people.has(p));
  if (waitEndedNotice?.stop && stopFor[0] !== undefined) waitEndedNotice = { ...waitEndedNotice, stop: { ...waitEndedNotice.stop, person: stopFor[0] } };
  const stop = waitEndedNotice?.stop === undefined ? [] : stopFor.length > 0 ? stopFor : keepers;
  // Anyone can take over a screen, even if a separate question is for one person.
  const waits = waitsForPeople(takeover ? [undefined] : [...lightWaiters(r, tailDesc, items, people, ownerPersonId), ...stop], (p) => people.has(p));
  return {
    projectRef: r,
    needsYou: waits.needsYou,
    ...(waits.for ? { needsYouFor: waits.for } : {}),
    leadWorking,
    ...(orderWait ? { orderWait } : {}),
    ...(asleep && !leadWorking ? { leadAsleep: true } : {}),
    ...(idleAt !== undefined ? { leadIdleAt: idleAt } : {}),
    ...(waitEnded !== undefined ? { waitEndedAt: waitEnded.at } : {}),
    ...(waitEndedNotice !== undefined ? { waitEndedNotice } : {}),
    lastSeq: recent?.seq ?? 0,
    ...(recent ? { lastMessageAt: recent.createdAt } : {}),
    ...(items.length > 0 ? { openItems: items } : {}),
    ...(nudges.length > 0 ? { nudges } : {}),
    ...(merges !== undefined ? { toMerge: merges } : {}),
    ...(status ? { status: { line: status.line, at: isoMs(status.atMs) } } : {}),
  };
}

/** The project's chat state; `leadWorking` is the lead's own. */
export async function state(
  tx: Tx,
  clock: Clock,
  r: ProjectRef,
  leadWorking: boolean,
  preloadedLast?: { message: ChatMessage | undefined },
): Promise<ChatState> {
  // All independent reads sent together in one round trip.
  const [recentRow, openRows, nudges, people, tailDesc, leadInfo, statusRaw, held, waitEnded, merges, agents] = await together(
    preloadedLast !== undefined
      ? Promise.resolve(undefined)
      : tx<{ seq: string; created_at: string }[]>`select seq, data ->> 'createdAt' as created_at from chat_messages
          where machine_id = ${r.machineId} and project_id = ${r.projectId}
            and ${visibleChat(tx)}
          order by seq desc limit 1`,
    openWaitRows(tx, r),
    nudgesListed(tx, clock, r),
    onTeam(tx),
    tx<TailLightRow[]>`
      select ${lightColumns(tx)}
      from chat_messages
      where machine_id = ${r.machineId} and project_id = ${r.projectId}
        and data ->> 'author' in ('lead', 'human') and data -> 'history' is null
      order by seq desc limit ${WAIT_WINDOW}`,
    tx<{ asleep: string | null; status: string | null; idle_ms: string | null; order_wait: string | null }[]>`
      select t.data ->> 'asleep' as asleep, t.data ->> 'status' as status, ${orderWaitOf(tx)} as order_wait,
        case when ${leadWorking} then null else ${leadRunEnd(tx)} end as idle_ms
      from leads l
      left join threads t on t.machine_id = coalesce(l.thread_machine, l.machine_id) and t.thread_id = l.thread_id
      where l.machine_id = ${r.machineId} and l.project_id = ${r.projectId} limit 1`,
    statusOf(tx, r),
    heldLines(tx, r, CHAT_OPEN_ITEMS_MAX),
    waitEndedOf(tx, r),
    toMerge(tx, r),
    stoppedAgents(tx, r),
  );
  const open = openRows.flatMap((row) => row.data ?? []);
  const takeover = openRows.some((row) => row.data === null);
  const recent: RecentLight | undefined =
    preloadedLast !== undefined
      ? preloadedLast.message
        ? { seq: preloadedLast.message.seq, createdAt: preloadedLast.message.createdAt }
        : undefined
      : recentRow?.[0]
        ? { seq: Number(recentRow[0].seq), createdAt: recentRow[0].created_at }
        : undefined;
  const { rowsDesc, lastHumanMs: humanMs } = await resolveTailLight(tx, r, tailDesc, statusRaw !== undefined);
  const status = statusRaw === undefined ? undefined : statusShown(statusRaw, humanMs);
  const lead = leadInfo[0];
  const asleep = lead?.asleep === "true" && lead.status !== "running" && lead.status !== "waiting";
  const idleAt = leadWorking ? undefined : lead?.idle_ms == null ? IDLE_SINCE_EVER : new Date(Number(lead.idle_ms)).toISOString();
  // What still names someone removed (before their removal handed it on, `handOn`) waits on the owner.
  const needOwner =
    open.some((m) => m.for !== undefined && !people.has(m.for.personId)) ||
    rowsDesc.some((m) => m.for_person_id !== null && !people.has(m.for_person_id));
  const [to, keepers] = await together(
    needOwner ? owner(tx, r) : Promise.resolve(undefined),
    held.length > 0 || waitEnded?.notice?.stop || agents.size > 0 ? admins(tx) : Promise.resolve([] as string[]),
  );
  return buildState(r, leadWorking, recent, open, takeover, nudges, people, to?.personId, rowsDesc, asleep, idleAt, status, held, keepers, waitEnded, lead?.order_wait, merges.get(`${r.machineId}/${r.projectId}`), agents.get(`${r.machineId}/${r.projectId}`));
}

/**
 * Every project's chat state in one batched pass (for fleetd_status and status_get): a fixed handful of bulk queries
 * in one round trip regardless of how many bots the team has, instead of a dozen per bot. When `working` is omitted,
 * each bot's `leadWorking` is derived directly from its lead's thread row (saving a separate round trip).
 * Only what the asker sees: the chats are of whoever lists them.
 */
export async function chatStates(
  tx: Tx,
  clock: Clock,
  refs: readonly ProjectRef[],
  working?: ReadonlySet<string>,
): Promise<ChatState[]> {
  if (refs.length === 0) return [];
  if (refs.length === 1 && working !== undefined) {
    const r = refs[0] as ProjectRef;
    return [await state(tx, clock, r, working.has(`${r.machineId}/${r.projectId}`))];
  }
  const keys = refs.map((r) => ({ m: r.machineId, p: r.projectId }));
  const keySet = new Set(refs.map((r) => `${r.machineId}/${r.projectId}`));
  const now = clock.now();
  // Check each bot's tail as one page. Any insert, edit or deletion changing that page changes
  // its ordered row versions. Only then read the messages themselves, in the same statement.
  const tails = keptRows<TailLightRow[]>(tx, "chat/tails");
  const [recentRows, openRows, nudgeRows, people, tailRows, leadRows, statusRows, heldRows, waitEndedBy, merges, agentsBy] = await together(
    tx<{ m: string; p: string; seq: string; created_at: string }[]>`
      select k.m, k.p, m.seq, m.created_at
      from jsonb_to_recordset(${keys}::jsonb) as k(m text, p text)
      cross join lateral (
        select seq, data ->> 'createdAt' as created_at from chat_messages where machine_id = k.m and project_id = k.p
          and ${visibleChat(tx)}
        order by seq desc limit 1
      ) m`,
    // Flat partial-index scans (1 index search for the whole team instead of N lateral searches).
    openWaitRows(tx),
    tx<{ machine_id: string; project_id: string; data: ChatMessage }[]>`
      select machine_id, project_id, data from chat_messages
      where (data #>> '{nudge}') is not null and (data #>> '{nudge,cleared}') is null order by seq`,
    onTeam(tx),
    tx<KeptRow[]>`
      select k.m || '/' || k.p as key, page.version,
        ${tails.body(tx`(k.m || '/' || k.p)`, tx`page.version`, tx`(
          select json_agg(to_jsonb(light) || jsonb_build_object('seq', light.seq::text, 'created_ms', light.created_ms::text)
                          order by light.seq desc)::text from (
            select ${lightColumns(tx)} from chat_messages where machine_id = k.m and project_id = k.p
              and seq >= page.oldest and data ->> 'author' in ('lead', 'human') and data -> 'history' is null
          ) light
        )`)} as body
      from jsonb_to_recordset(${keys}::jsonb) as k(m text, p text)
      cross join lateral (
        select min(seq) as oldest, string_agg(version, ',' order by seq desc) as version from (
          select ${tails.version} as version, seq
          from chat_messages where machine_id = k.m and project_id = k.p
            and data ->> 'author' in ('lead', 'human') and data -> 'history' is null order by seq desc limit ${WAIT_WINDOW}
        ) recent
      ) page where page.version is not null`,
    tx<{ m: string; p: string; asleep: string | null; status: string | null; idle_ms: string | null; order_wait: string | null }[]>`
      select l.machine_id as m, l.project_id as p, t.data ->> 'asleep' as asleep, t.data ->> 'status' as status, ${orderWaitOf(tx)} as order_wait,
        case when coalesce(t.data ->> 'status', '') in ('running', 'waiting') then null else ${leadRunEnd(tx)} end as idle_ms
      from jsonb_to_recordset(${keys}::jsonb) as k(m text, p text)
      join leads l on l.machine_id = k.m and l.project_id = k.p
      left join threads t on t.machine_id = coalesce(l.thread_machine, l.machine_id) and t.thread_id = l.thread_id`,
    tx<{ m: string; p: string; line: string; at_ms: string }[]>`
      select s.machine_id as m, s.project_id as p, s.line, s.at_ms
      from jsonb_to_recordset(${keys}::jsonb) as k(m text, p text)
      join chat_status_lines s on s.machine_id = k.m and s.project_id = k.p`,
    tx<{ machine_id: string; project_id: string; data: unknown }[]>`
      select machine_id, project_id, data from chat_messages where (data #>> '{remembered,hold}') = 'waiting' and data #>> '{remembered,scope}' = 'project' order by seq`,
    waitEndedMany(tx, refs),
    toMerge(tx),
    stoppedAgents(tx),
  );

  const pk = (m: string, p: string) => `${m}/${p}`;
  const recentBy = new Map<string, RecentLight>();
  for (const row of recentRows) recentBy.set(pk(row.m, row.p), { seq: Number(row.seq), createdAt: row.created_at });

  const openBy = new Map<string, OpenMessage[]>();
  const takeovers = new Set<string>();
  for (const row of openRows) {
    const k = pk(row.machine_id, row.project_id);
    if (!keySet.has(k)) continue;
    if (row.data === null) {
      takeovers.add(k);
      continue;
    }
    const list = openBy.get(k);
    if (list) list.push(row.data);
    else openBy.set(k, [row.data]);
  }

  // Group nudges and expire stale ones in one pass.
  const nudgesBy = new Map<string, ChatOpenNudge[]>();
  const expiredNudges: ChatMessage[] = [];
  const rawNudgesBy = new Map<string, ChatMessage[]>();
  for (const row of nudgeRows) {
    const k = pk(row.machine_id, row.project_id);
    if (!keySet.has(k)) continue;
    const list = rawNudgesBy.get(k);
    if (list) list.push(row.data);
    else rawNudgesBy.set(k, [row.data]);
  }
  for (const [k, all] of rawNudgesBy) {
    const open = all.filter((m) => m.nudge && nudgeWaiting(m.nudge, now));
    for (const m of all) if (!(m.nudge && nudgeWaiting(m.nudge, now))) expiredNudges.push(m);
    const at = (m: ChatMessage) => parseMs(m.nudge?.at ?? "") ?? -Infinity;
    open.sort((a, b) => at(a) - at(b) || a.seq - b.seq);
    nudgesBy.set(
      k,
      open.flatMap((m) => (m.nudge ? [{ messageId: m.messageId, reason: m.nudge.reason, at: m.nudge.at }] : [])).slice(0, CHAT_NUDGES_MAX),
    );
  }
  if (expiredNudges.length > 0) {
    await eventsFirst(tx);
    for (const m of expiredNudges) {
      await update(tx, m.messageId, (s) => {
        if (!s.nudge || s.nudge.cleared !== undefined) return false;
        s.nudge.cleared = "expired";
        return true;
      });
    }
  }

  const tailBy = new Map<string, TailLightRow[]>();
  for (const row of tailRows) tailBy.set(row.key, tails.take(row));
  const leadBy = new Map(leadRows.map((row) => [pk(row.m, row.p), row]));
  const statusBy = new Map(statusRows.map((row) => [pk(row.m, row.p), { line: row.line, atMs: Number(row.at_ms) }]));
  const heldBy = new Map<string, ChatMessage[]>();
  for (const row of heldRows) {
    const k = pk(row.machine_id, row.project_id);
    if (!keySet.has(k)) continue;
    let msg: ChatMessage;
    try {
      msg = (typeof row.data === "string" ? JSON.parse(row.data) : row.data) as ChatMessage;
    } catch {
      continue;
    }
    const list = heldBy.get(k);
    if (list) {
      if (list.length < CHAT_OPEN_ITEMS_MAX) list.push(msg);
    } else heldBy.set(k, [msg]);
  }

  // If caller passed custom `working` where a thread reports running/waiting in DB yet working says false, fetch idle_ms.
  const extraIdleRefs =
    working === undefined
      ? []
      : refs.filter((r) => {
          const k = pk(r.machineId, r.projectId);
          const lead = leadBy.get(k);
          return !working.has(k) && (lead?.status === "running" || lead?.status === "waiting");
        });
  const [resolved, extraIdleRows] = await together(
    together(
      ...refs.map((r) => {
        const k = pk(r.machineId, r.projectId);
        return resolveTailLight(tx, r, tailBy.get(k) ?? [], statusBy.has(k));
      }),
    ),
    extraIdleRefs.length === 0
      ? Promise.resolve([] as { m: string; p: string; created_ms: string | null }[])
      : tx<{ m: string; p: string; created_ms: string | null }[]>`
          select l.machine_id as m, l.project_id as p, ${leadRunEnd(tx)} as created_ms
          from jsonb_to_recordset(${extraIdleRefs.map((r) => ({ m: r.machineId, p: r.projectId }))}::jsonb) as k(m text, p text)
          join leads l on l.machine_id = k.m and l.project_id = k.p`,
  );
  const extraIdleBy = new Map(extraIdleRows.map((row) => [pk(row.m, row.p), row.created_ms]));

  // The chats something waits in on someone removed, each to its own owner; the admins once for the whole batch.
  const needOwner: ProjectRef[] = [];
  for (let i = 0; i < refs.length; i++) {
    const k = pk(refs[i]!.machineId, refs[i]!.projectId);
    if (
      (openBy.get(k) ?? []).some((m) => m.for !== undefined && !people.has(m.for.personId)) ||
      resolved[i]!.rowsDesc.some((m) => m.for_person_id !== null && !people.has(m.for_person_id))
    )
      needOwner.push(refs[i]!);
  }
  const needAdmins = heldBy.size > 0 || agentsBy.size > 0 || [...waitEndedBy.values()].some((w) => w.notice?.stop);
  const [keepers, ...owners] = await together(needAdmins ? admins(tx) : Promise.resolve([] as string[]), ...needOwner.map((r) => owner(tx, r)));
  const ownerBy = new Map(needOwner.map((r, i) => [pk(r.machineId, r.projectId), owners[i]?.personId]));

  return refs.map((r, i) => {
    const k = pk(r.machineId, r.projectId);
    const lead = leadBy.get(k);
    const isWorking = working !== undefined ? working.has(k) : lead?.status === "running" || lead?.status === "waiting";
    const asleep = lead?.asleep === "true" && lead.status !== "running" && lead.status !== "waiting";
    const idleMs = extraIdleBy.has(k) ? extraIdleBy.get(k) : lead?.idle_ms;
    const idleAt = isWorking ? undefined : idleMs == null ? IDLE_SINCE_EVER : new Date(Number(idleMs)).toISOString();
    const rawStatus = statusBy.get(k);
    const status = rawStatus === undefined ? undefined : statusShown(rawStatus, resolved[i]!.lastHumanMs);
    return buildState(
      r,
      isWorking,
      recentBy.get(k),
      openBy.get(k) ?? [],
      takeovers.has(k),
      nudgesBy.get(k) ?? [],
      people,
      ownerBy.get(k),
      resolved[i]!.rowsDesc,
      asleep,
      idleAt,
      status,
      heldBy.get(k) ?? [],
      keepers,
      waitEndedBy.get(k),
      lead?.order_wait,
      merges.get(k),
      agentsBy.get(`${r.machineId}/${r.projectId}`),
    );
  });
}

/**
 * What waited on a person removed from the team goes to its owner, a limited bot's to someone on it (src/people's FORGETS, in the removal's
 * transaction): each open card and unanswered lead question for them is re-addressed and announced, each such
 * chat's state told again, and its lead woken with the facts so it writes a message to the owner in its own words.
 */
export async function handOn(tx: Tx, personId: string, now: number): Promise<void> {
  const clock: Clock = { now: () => now };
  const [removedRow] = await tx<{ name: string | null }[]>`select name from people where person_id = ${personId}`;
  const fromName = removedRow?.name?.trim() || "A removed member";
  // A card or question is a lead's: each bot with one.
  const projects = await tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from leads`;
  const { wakeLead } = await import("../leads/lead_wakes.ts");
  const who = await inboxes(tx);
  for (const { machine_id: machineId, project_id: projectId } of projects) {
    const r: ProjectRef = { machineId, projectId };
    const [open, messages] = await Promise.all([openItems(tx, r), asked(tx, r)]);
    const theirs = (m: ChatMessage) => m.for?.personId === personId;
    const waiting = waitingIn(messages, open).filter(theirs);
    const there = new Set(waiting.map((m) => m.messageId));
    for (const { messageId } of (await staying(tx, r, who)).filter(theirs)) {
      const kept = there.has(messageId) ? undefined : await byId(tx, messageId);
      if (kept) waiting.push(kept);
    }
    if (waiting.length === 0) continue;
    const to = await owner(tx, r);
    if (!to) continue;
    // Asked before the new person switched the inbox on, they are still theirs.
    if (who.on.length > 0) await stay(tx, waiting.map((m) => m.messageId));
    for (const m of waiting) {
      await rewrite(tx, clock, m, (x) => {
        x.for = to;
      });
    }
    await recordActivity(tx, clock, r, {
      kind: "info",
      label: `Reassigned waiting items to ${to.name}`,
      detail: `${fromName} was removed from the workspace, so what waited on them waits on ${to.name} now.`,
      source: `person_removed:${personId}:${now}`,
    });
    await wakeLead(tx, clock, r, { kind: "line", line: "request", text: personRemovedWake(fromName, to.name, waiting.length) });
    await tellState(tx, clock, await state(tx, clock, r, await saidWorking(tx, r)));
  }
}

/** The chat's needs-you, for the areas that badge or notify on it (push). */
export async function needsYou(tx: Tx, clock: Clock, r: ProjectRef): Promise<boolean> {
  return (await state(tx, clock, r, false)).needsYou;
}

/** Tells the project's chat state again, the lead as last said: after a change outside a turn (a status line, a held memory line, a PR to merge). */
export async function retell(tx: Tx, clock: Clock, r: ProjectRef): Promise<void> {
  await tellState(tx, clock, await state(tx, clock, r, await saidWorking(tx, r)));
}

/** Whether `chat.waiting` last said the project's lead was working (tellState's key, `chat_said`). */
export async function saidWorking(tx: Tx, r: ProjectRef): Promise<boolean> {
  const [was] = await tx<{ said: string }[]>`select said from chat_said where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  try {
    return was !== undefined && (JSON.parse(was.said) as unknown[])[1] === true;
  } catch {
    return false;
  }
}

/** What hears that a bot now waits on the person, in the transaction that made it so (`whenWaits`). */
export type Waits = (tx: Tx, now: number, s: ProjectChatState) => Promise<void>;
let waits: Waits = async () => {};

/**
 * Sets what hears that a bot's chat turned to waiting on the person (a question for them, a request, a held memory
 * line): the connections area, as an instance starts, so chat doesn't import it. One for the process, as a job kind
 * is (`soonKind`): every instance sets the same.
 */
export function whenWaits(hear: Waits): void {
  waits = hear;
}

/** The chats whose `chat.waiting` last said the bot is stopped for a person to end; `r`: only that one, if it did. */
export async function saidStop(tx: Tx, r?: ProjectRef): Promise<ProjectRef[]> {
  return (await tx<{ m: string; p: string }[]>`select machine_id as m, project_id as p from chat_said
    where ${r ? tx`machine_id = ${r.machineId} and project_id = ${r.projectId} and` : tx``} said like '%"waitEndedNotice":{%"stop":{%'`).map(({ m, p }) => ({ machineId: m, projectId: p }));
}

/** Whether a `chat_said` key said the chat waited on the person. */
function saidWaits(said: string | undefined): boolean {
  if (said === undefined) return false;
  try {
    return (JSON.parse(said) as unknown[])[0] === true;
  } catch {
    return false;
  }
}

/**
 * Announces `chat.waiting` when the needs-you, working or asleep state, the open items or the waiting nudges changed;
 * with `always`, whatever changed: the lead's end (`leadIdleAt`, not in the key) is news of its own when the apps never
 * heard it start (a turn refused within a second), which only this event tells them.
 */
export async function tellState(tx: Tx, clock: Clock, s: ChatState, always = false, preloadedSaid?: string | null): Promise<void> {
  // An awake lead's key is as it was before `leadAsleep`: a deploy announces no change for it.
  const said: unknown[] = [s.needsYou, s.leadWorking, (s.openItems ?? []).map((i) => i.messageId), (s.nudges ?? []).map((n) => n.messageId), s.needsYouFor ?? null];
  if (s.leadAsleep) said.push(true);
  if (s.orderWait) said.push({ orderWait: s.orderWait });
  // A status line is part of it (the hub's key): a new one, or one a person's message set aside, tells the apps. A chat
  // with none keeps the key it had before status lines, so a deploy announces no change for it.
  if (s.status) said.push({ status: s.status.line });
  if (s.waitEndedAt !== undefined) said.push({ waitEndedAt: s.waitEndedAt });
  if (s.waitEndedNotice !== undefined) said.push({ waitEndedNotice: s.waitEndedNotice });
  if (s.toMerge !== undefined) said.push({ toMerge: s.toMerge });
  const now = JSON.stringify(said);
  const r = s.projectRef;
  // Unchanged as last said: nothing is locked. Else the team's events counter before the row (`eventsFirst`): the
  // stream and a lead's mirror tell a chat's state after events of their own.
  const was =
    preloadedSaid !== undefined
      ? preloadedSaid === null
        ? undefined
        : { said: preloadedSaid }
      : (await tx<{ said: string }[]>`select said from chat_said where machine_id = ${r.machineId} and project_id = ${r.projectId}`)[0];
  if (was?.said === now && !always) return;
  await eventsFirst(tx);
  const changed = await tx`insert into chat_said (machine_id, project_id, said) values (${r.machineId}, ${r.projectId}, ${now})
    on conflict (team_id, machine_id, project_id) do update set said = excluded.said where chat_said.said is distinct from excluded.said
    returning 1`;
  if (changed.length === 0 && !always) return;
  // It turned to waiting on the person just now: once per turn, whatever it waits on.
  if (changed.length > 0 && s.needsYou && !saidWaits(was?.said)) await waits(tx, clock.now(), s);
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type: "chat.waiting",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: s.needsYou ? "The lead waits on you" : s.leadWorking ? "The lead is working" : "The lead is idle",
    data: s,
  });
}

/** The project's nudges still waiting, oldest first; those a day old are marked expired as they are found. */
async function openNudges(tx: Tx, clock: Clock, r: ProjectRef): Promise<ChatMessage[]> {
  const now = clock.now();
  // By the partial index `chat_nudges_waiting`.
  const all = read(await tx<Row[]>`select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and (data #>> '{nudge}') is not null and (data #>> '{nudge,cleared}') is null order by seq`);
  const open = all.filter((m) => m.nudge && nudgeWaiting(m.nudge, now));
  const expired = all.filter((m) => !(m.nudge && nudgeWaiting(m.nudge, now)));
  // The team's events counter before the messages' rows (`eventsFirst`), as their writers take them: a chat's open
  // reads it unlocked, and writes only here.
  if (expired.length > 0) await eventsFirst(tx);
  for (const m of expired) {
    await update(tx, m.messageId, (s) => {
      if (!s.nudge || s.nudge.cleared !== undefined) return false;
      s.nudge.cleared = "expired";
      return true;
    });
  }
  const at = (m: ChatMessage) => parseMs(m.nudge?.at ?? "") ?? -Infinity;
  return open.sort((a, b) => at(a) - at(b) || a.seq - b.seq);
}

async function nudgesListed(tx: Tx, clock: Clock, r: ProjectRef): Promise<ChatOpenNudge[]> {
  return (await openNudges(tx, clock, r)).flatMap((m) => (m.nudge ? [{ messageId: m.messageId, reason: m.nudge.reason, at: m.nudge.at }] : [])).slice(0, CHAT_NUDGES_MAX);
}

/** A nudge for `message`; past the cap, the oldest waiting one is replaced. */
async function makeRoom(tx: Tx, clock: Clock, message: ChatMessage, reason: string): Promise<ChatNudge> {
  const others = (await openNudges(tx, clock, message.projectRef)).filter((m) => m.messageId !== message.messageId);
  const over = Math.max(others.length + 1 - CHAT_NUDGES_MAX, 0);
  for (const old of others.slice(0, over)) await clearNudge(tx, clock, old, "replaced");
  return { reason, at: isoMs(clock.now()) };
}

/** The nudge no longer waits: seen, dismissed or replaced. False when it wasn't waiting. */
export async function clearNudge(tx: Tx, clock: Clock, message: ChatMessage, how: ChatNudgeCleared): Promise<boolean> {
  const cleared = await update(tx, message.messageId, (m) => {
    if (!m.nudge || m.nudge.cleared !== undefined) return false;
    m.nudge.cleared = how;
    m.updatedAt = isoMs(clock.now());
    return true;
  });
  if (!cleared) return false;
  await announce(tx, clock, cleared);
  return true;
}

/** How many messages agent key `keyId` wrote in the last minute, by the recent-agent index. */
export async function agentSends(tx: Tx, clock: Clock, keyId: string): Promise<number> {
  const [row] = await forEveryBot(tx, "a key's messages are counted over all the bots it writes to", () => tx<{ n: string }[]>`select count(*) as n from chat_messages
    where data ->> 'author' = 'agent' and created_ms > ${clock.now() - 60_000} and starts_with(request, ${`${keyId}:`})`.execute());
  return Number(row?.n ?? 0);
}

/** How many messages one of fleetd's own agents, writing as `by` (the bridge between projects), wrote in the last minute. */
export async function agentSendsBy(tx: Tx, clock: Clock, by: string): Promise<number> {
  const [row] = await forEveryBot(tx, "an agent's messages are counted over all the bots it writes to", () => tx<{ n: string }[]>`select count(*) as n from chat_messages
    where data ->> 'author' = 'agent' and created_ms > ${clock.now() - 60_000} and data ->> 'by' = ${by}`.execute());
  return Number(row?.n ?? 0);
}

/** Flags the message `source` names once it lands, for a reply the lead nudged before the chat had it. */
export async function nudgeOnLanding(tx: Tx, clock: Clock, source: string, reason: string): Promise<void> {
  await tx`delete from chat_pending_nudges where at_ms <= ${clock.now() - PENDING_MS} and right(source, 1) <> ':'`;
  await tx`insert into chat_pending_nudges (source, reason, at_ms) values (${source}, ${reason}, ${clock.now()})
    on conflict (team_id, source) do update set reason = excluded.reason, at_ms = excluded.at_ms`;
}

/** A nudge waiting on `source` that will never land. */
export async function dropNudge(tx: Tx, source: string): Promise<void> {
  await tx`delete from chat_pending_nudges where source = ${source}`;
}

/** The seq of message `id` when it is one of `r`'s chat. */
export async function seqIn(tx: Tx, r: ProjectRef, id: string): Promise<number | undefined> {
  const n = nOf(id);
  if (n === undefined) return undefined;
  const [row] = await tx<{ seq: string }[]>`select seq from chat_messages where n = ${n} and machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return row ? Number(row.seq) : undefined;
}

/** The message at `seq` with up to `before` visible messages before it and `after` visible messages after it, oldest first. */
export async function around(tx: Tx, r: ProjectRef, seq: number, before: number, after: number) {
  const back = (await readQuoted(tx, await tx<Row[]>`select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and seq <= ${seq}
    and ${visibleChat(tx)}
    order by seq desc limit ${before + 1}`)).reverse();
  const forth = await readQuoted(tx, await tx<Row[]>`select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and seq > ${seq}
    and ${visibleChat(tx)}
    order by seq asc limit ${after}`);
  const messages = [...back, ...forth];
  const first = messages[0]?.seq ?? seq;
  const last = messages[messages.length - 1]?.seq ?? seq;
  const [edge] = await tx<{ before: boolean; after: boolean }[]>`select
    exists (select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq < ${first}
      and ${visibleChat(tx)}) as before,
    exists (select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq > ${last}
      and ${visibleChat(tx)}) as after`;
  return { messages, moreBefore: edge?.before ?? false, moreAfter: edge?.after ?? false };
}

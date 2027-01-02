// The chat's tools (the hub's hub/chat/tools.ts and flow.ts, and `agent_messages` from hub/steer): a person's message
// stored at once and held for the lead, a page of the chat, the chat's Stop and project_stop, a nudge seen, and what
// a project's agents wrote to each other.
//
// What the hub does in its process, and what does here:
// - A held message goes to the lead (`go`): the leads area's, so it is handed on as `Leads.deliver` (by default its
//   `leads.chat_message` job) in the sender's transaction, and stays held and queued until the lead's session took
//   it. The hub's per-project send lock is the chat's row lock (./messages.ts).
// - A stop interrupts the lead's turn and stops the project's orders and agents: `Leads.stop`, the leads and tasks
//   areas' (../leads/stop.ts). It waits on the lead's machine, so both Stop tools hold no transaction, and it answers
//   "stopped" only when that machine said so. What a Stop came to is written here (`recordStop`), as is its idempotence
//   by clientRequestId.
// - The project's past read into its chat once: its orders, people's steers and the retired questions tool's asks
//   are rows read here, in the hub's own words (hub/chat/history); the lead's own messages from its session are the
//   leads area's to land (`add`, `finish`).
import type {
  AgentMessage,
  AgentMessageRecipient,
  AgentMessagesInput,
  AgentMessagesOutput,
  ChatAskDismissInput,
  ChatHistoryInput,
  ChatHistoryOutput,
  ChatMessage,
  ChatNudgeClearInput,
  ChatReplyTo,
  ChatSendInput,
  ChatStartNowInput,
  ChatStartNowOutput,
  ChatSendOutput,
  ChatStopInput,
  ChatStopOutput,
  LeadText,
  ProjectChatState,
  ProjectRef,
  ProjectStopInput,
  ProjectStopOutput,
  Workstream,
} from "fleetd/contracts";
import { requireWriter } from "fleetd/hub/api/grants";
import { order, question, steer } from "fleetd/hub/chat/history";
import { CHAT_PAGE_MAX } from "fleetd/hub/chat/rules";
import { offerOptions, tapped } from "fleetd/hub/watchers/checkin";
import { dismissedAskWake, stopKept, stopLine } from "fleetd/hub/chat/lead_text";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { noteFirst } from "../plugs.ts";
import { ToolError } from "fleetd/shared/errors";
import { answered } from "fleetd/hub/inbox/rules";
import { ExecutorError } from "fleetd/hub/executor/error";
import { fromExecutor } from "fleetd/hub/link/node_errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { audit } from "../audit/record.ts";
import { addJob, allows, type Call, type Caller, isHuman, outside, requireHuman, requireRole, type Service, together, type Tx, unknownProject } from "../area.ts";
import { executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";
import { tracked } from "../tasks/executor/store.ts";
import { machine } from "../link/area.ts";
import { CONNECT_MODEL_WAITING, hostedNoModel, noModelOn, ownNoModel, switchOnWaiting } from "../leads/no_model.ts";
import { placeLead } from "../leads/place.ts";
import { activityBySource, recordActivity } from "./activity.ts";
import { filling } from "./find.ts";
import { announceMention, resolveMentions } from "./mentions.ts";
import { me } from "./prefs.ts";
import { cardsFor } from "./cards.ts";
import { add, AGENT_PER_MINUTE, answerable, agentSends, agentSendsBy, around, byId, byRequest, bySender, bySource, chatStates, clearNudge, dismissAsk, dismissQuestions, ensure, isHeld, type NewMessage, page, seqIn, state, tellState, waitingPage } from "./messages.ts";
import { LEAD_MESSAGE_JOB, LEAD_WAKE_JOB, ports, type Ports, type Presser, type Stopped } from "./ports.ts";
import { settingsPath } from "../settings_path.ts";

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;
const refusedWith = (message: string, fix: string) => new ToolError("forbidden", message, fix);

/** The project's past as chat messages (the hub's chat/history.ts): orders and how they ended, people's steers, old asks. */
async function past(tx: Tx, r: ProjectRef): Promise<NewMessage[]> {
  const out: NewMessage[] = [];
  const orders = await tx<{ data: Workstream }[]>`select data from workstreams
    where machine_id = ${r.machineId} and project_id = ${r.projectId} order by n desc limit 500`;
  // An order is read as the hub keeps it; a row without its words (none the hub writes) has nothing to read.
  for (const { data: w } of orders) if (w.source) out.push(...order(w));
  const ids = orders.map((o) => o.data.workstreamId);
  if (ids.length > 0) {
    for (const row of await tx<{ n: string; data: Record<string, unknown> }[]>`select n, data from steers where workstream_id = any (string_to_array(${ids.join(",")}, ',')) order by n`) {
      const m = steer(Number(row.n), row.data);
      if (m) out.push(m);
    }
  }
  const asks = await tx<{ data: Record<string, unknown> }[]>`select data from legacy_asks
    where data #>> '{projectRef,machineId}' = ${r.machineId} and data #>> '{projectRef,projectId}' = ${r.projectId}`;
  for (const { data } of asks) out.push(...question(data));
  return out;
}

/** Reads the project's past into its chat once, and holds the chat for the rest of the transaction. */
export const ensureChat = (tx: Tx, clock: Clock, r: ProjectRef) => ensure(tx, clock, r, () => past(tx, r));

/** The project's chat state, announced as `chat.waiting` when it changed. */
export async function told(
  tx: Tx,
  clock: Clock,
  p: Ports,
  r: ProjectRef,
  preloadedLast?: { message: ChatMessage | undefined },
): Promise<ProjectChatState> {
  const s = await state(tx, clock, r, await p.leads.working(tx, r), preloadedLast);
  await tellState(tx, clock, s);
  return s;
}

/** Who writes a message, from the key, never from the text. */
type Writer = { author: "human" | "agent"; by: string; person?: ChatMessage["person"]; client?: ChatMessage["client"] };

/**
 * A human key writes as the human, from the app unless it says otherwise; any other key as an agent, by its name. A
 * message sent from inside a fleetd session is an agent's whatever key it holds, and the project's own lead and tasks
 * are refused: they talk through their fleetd tools.
 */
async function writerOf(tx: Tx, caller: Caller, input: ChatSendInput): Promise<Writer> {
  const r = input.projectRef;
  if (input.session !== undefined) {
    const [lead] = await tx`select 1 from leads where machine_id = ${r.machineId} and project_id = ${r.projectId} and thread_id = ${input.session}`;
    if (lead) throw refusedWith("This bot's lead can't write to its own chat.", "What you write in your turn is your chat message; talk to your agents with message_agent.");
    const [task] = await tx`select 1 from tasks where machine_id = ${r.machineId} and project_id = ${r.projectId} and thread_id = ${input.session}`;
    if (task) throw refusedWith("A task can't write to its own lead's chat.", "Tell your lead through your fleetd tools: report, or ask_lead.");
    if (isHuman(caller)) throw refusedWith("An agent's session can't write as the human.", "Write with an agent key of your own: fleetd workspace key create --agent <name>.");
  }
  if (isHuman(caller)) return { author: "human", by: caller.name, ...(caller.person ? { person: caller.person } : {}), client: input.client ?? "app" };
  return { author: "agent", by: caller.name };
}

/** Keeps `tz` as the zone of the person writing (the hub's leads/zone.ts `setZone`); existing schedules keep theirs. */
async function keepZone(tx: Tx, personId: string, tz: string): Promise<void> {
  await tx`update people set tz = ${tz} where person_id = ${personId} and tz is distinct from ${tz}`;
}

/** An IANA zone name fleetd can use. */
function zone(name: string): string | undefined {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return name;
  } catch {
    return undefined;
  }
}

/**
 * Why nothing reaches the bot's lead now; undefined when the lead's machine is linked or another eligible place can
 * take it. Never blames a bot's original machine once placement can run it elsewhere or tells a person to re-add a
 * removed machine. A lead that would run on fleetd's computers while no model is connected says that, with Connect
 * beside it in the apps (src/leads/no_model.ts). Its first sentence is what the chat shows, so it says it plainly and
 * names the machine.
 */
async function machineAway(tx: Tx, clock: Clock, p: Ports, r: ProjectRef, person?: string): Promise<string | undefined> {
  const [lead] = await tx<{ on: string }[]>`
    select coalesce(thread_machine, machine_id) as on from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  if (!lead) {
    const place = await placeLead(tx, clock.now());
    const hosted = place === RUNNER_ID || (place === undefined && r.machineId === RUNNER_ID && (await p.link.state(tx, RUNNER_ID))?.linked === true);
    if ((place !== undefined || hosted) && (await noModelOn(tx, r))) return switchOnWaiting();
    if (hosted && (await hostedNoModel(tx, r, undefined, person))) return CONNECT_MODEL_WAITING;
    if (place !== undefined || hosted) return undefined;
    const [anyMachine] = await tx`select 1 from machines limit 1`;
    if (!anyMachine && r.machineId !== RUNNER_ID) return undefined;
    return await noMachineWaiting(tx, r);
  }
  const m = lead.on;
  if (m === RUNNER_ID) {
    if (!(await p.link.state(tx, m))?.linked) return "This bot's computer is restarting, so your message waits and goes in once it's back.";
    if (await noModelOn(tx, r)) return switchOnWaiting();
    return (await hostedNoModel(tx, r, undefined, person)) ? CONNECT_MODEL_WAITING : undefined;
  }
  if ((await p.link.state(tx, m))?.linked) return (await noModelOn(tx, r)) ? switchOnWaiting() : undefined;
  const stored = await machine(tx, m);
  if (!stored) {
    if ((await placeLead(tx, clock.now(), { exclude: [m] })) !== undefined) return undefined;
    return await noMachineWaiting(tx, r);
  }
  const name = stored.name?.trim() || m;
  return `${name} isn't connected, so your message waits and goes in once it's back or the lead carries on elsewhere. If ${name} is on, Repair it in ${settingsPath()} › Machines.`;
}

/** What a message says while no machine can take its lead: no model connected, said as that, else none online. */
const noMachineWaiting = async (tx: Tx, r: ProjectRef): Promise<string> =>
  (await ownNoModel(tx, r)) ? CONNECT_MODEL_WAITING : "No machine is online right now, so your message waits and goes in once a computer is ready.";

/** Whether a held message is already on its way to the lead: a resend doesn't hand it on twice. */
async function handedOn(tx: Tx, message: ChatMessage): Promise<boolean> {
  return (await tx`select 1 from jobs where kind = ${LEAD_MESSAGE_JOB} and data ->> 'messageId' = ${message.messageId} limit 1`).length > 0;
}

/** One status/activity notice from fleetd for a bot (never persisted as a chat message). */
export async function systemLine(tx: Tx, clock: Clock, r: ProjectRef, text: string, source?: string): Promise<ChatMessage> {
  return (await recordActivity(tx, clock, r, { kind: "info", label: text, text, ...(source !== undefined ? { source } : {}) })).message;
}

/**
 * A message one of fleetd's own agents writes to another project's lead, as the agent `by` (the bridge between
 * projects' `project_message`): stored held and handed to the lead as an agent key's message is, the same `request`
 * returning the stored one. `lead` marks one lead's text to another. Ten a minute per `by`, unless the caller counted
 * its own (`counted`: an Agent connector connection, by its id, as two of them may share a name). Why the lead doesn't
 * have it yet, when it doesn't.
 */
export async function sendAsAgent(
  run: Pick<Call, "tx" | "clock" | "service">,
  to: ProjectRef,
  by: string,
  text: string,
  request: string,
  lead?: LeadText,
  counted = false,
): Promise<{ message: ChatMessage; leadWaiting?: string }> {
  const { tx, clock, service } = run;
  const p = ports(service);
  let message = await byRequest(tx, to, request);
  if (!message) {
    if (!counted && (await agentSendsBy(tx, clock, by)) >= AGENT_PER_MINUTE) {
      throw new ToolError("invalid", `${by} wrote ${AGENT_PER_MINUTE} chat messages in the last minute.`, "Wait a minute, and put what you have in one message.");
    }
    await ensureChat(tx, clock, to);
    message = (await add(tx, clock, to, { author: "agent", text, request, by, ...(lead ? { lead } : {}), delivery: "queued", held: true })).message;
  }
  let leadWaiting: string | undefined;
  if (await isHeld(tx, message)) {
    if (!(await handedOn(tx, message))) await p.leads.deliver(tx, to, message, { now: false });
    if (message.delivery === "queued") leadWaiting = await machineAway(tx, clock, p, to);
  }
  await told(tx, clock, p, to);
  return { message, ...(leadWaiting === undefined ? {} : { leadWaiting }) };
}

/**
 * A quiet line in a project's own chat that its lead isn't sent (the hub's `noteSent`): what its lead texted another
 * bot's lead (the bridge), so the person reads both sides there. Idempotent per `request`.
 */
export async function noteSent(run: Pick<Call, "tx" | "clock" | "service">, r: ProjectRef, by: string, text: string, request: string, lead: LeadText): Promise<ChatMessage> {
  const { tx, clock, service } = run;
  await ensureChat(tx, clock, r);
  const { message } = await add(tx, clock, r, { author: "agent", text, request, by, lead });
  await told(tx, clock, ports(service), r);
  return message;
}

/**
 * The daily check-in's newest offer (src/automations/checkin.ts), when `text` is one of its buttons and nobody wrote
 * after it: the person's tap, as a reply to the offer's bubble (the hub's chat/flow.ts `offerTapped`). By the partial
 * index `chat_checkin_offers`, so a chat with none is never read through.
 */
async function offerTapped(tx: Tx, r: ProjectRef, text: string): Promise<{ message: ChatMessage; replyTo: ChatReplyTo } | undefined> {
  // The source's prefix is the hub's OFFER_SOURCE written out, as the index's condition has it (test/automations/checkin.test.ts holds them equal).
  const [row] = await tx<{ seq: string; data: ChatMessage }[]>`select seq, data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and source like 'checkin:%' order by seq desc limit 1`;
  if (!row) return undefined;
  const later = await tx`select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq > ${row.seq}
    and data ->> 'author' = 'human' limit 1`;
  if (later.length > 0) return undefined;
  const message = row.data;
  const options = offerOptions(message.text);
  if (message.author !== "lead" || options === undefined || !tapped(options, text)) return undefined;
  return { message, replyTo: { messageId: message.messageId, part: 0 } };
}

/**
 * `chat_send`: the message is stored at once, held, and handed to the lead. The same clientRequestId returns the
 * stored message, with `again` one sent before signing in again too, and hands it on again only if it isn't on its way.
 * `fromInbox`: an answer from the person's inbox (./inbox.ts), given before their key ended if it has since.
 */
export async function chatSend(call: Call, input: ChatSendInput, checkChips?: (tx: Tx) => Promise<void>, fromInbox = false): Promise<ChatSendOutput> {
  const { tx, caller, clock, service } = call;
  const p = ports(service);
  const r = input.projectRef;
  requireWriter(caller, input.by);
  requireRole(caller, "operate", r.machineId);
  if (input.text === "" && !(input.attachments?.length ?? 0)) throw new ToolError("invalid", "text is empty: write something, or attach a file");
  const request = `${caller.keyId}:${input.clientRequestId}`;
  // Pipeline the project lookup, writer check, and idempotency lookup in one round trip.
  const [[project], writer, existingMessage] = await together(
    tx<{ title: string }[]>`select data ->> 'title' as title from projects where machine_id = ${r.machineId} and project_id = ${r.projectId}`,
    writerOf(tx, caller, input),
    bySender(tx, r, caller, input.clientRequestId, input.again),
  );
  if (!project) throw new ToolError("not_found", `No bot ${r.projectId} on ${r.machineId}.`, "Pick a bot from fleetd_status.");
  // Keep the device's zone for interpreting this person's messages and stamping new schedules; existing schedules stay in theirs.
  const tz = writer.author === "human" && input.tz !== undefined ? zone(input.tz) : undefined;
  if (tz !== undefined && writer.person !== undefined) await keepZone(tx, writer.person.personId, tz);
  const now = input.now === true;
  if (now && writer.author !== "human") throw refusedWith("Only a person can stop the lead's step.", "Send it without now: the lead reads it at its next step.");
  if ((input.mentions?.length ?? 0) > 0 && writer.author !== "human") {
    throw refusedWith("Only a person can mention bots or teammates in chat.", "A bot's lead texts another bot's lead with project_message instead.");
  }
  const ids = input.attachments ?? [];
  let message = existingMessage;
  let createdNow = false;
  if (!message) {
    if (input.chips?.length) {
      if (writer.author !== "human") throw new ToolError("forbidden", "Only a person can assign model chips.");
      let previousEnd = 0;
      for (const { start, end } of input.chips) {
        if (start === undefined && end === undefined) continue;
        if (start === undefined || end === undefined || start < previousEnd || start >= end || end > input.text.length) {
          throw new ToolError("invalid", "Model chips must appear in order inside the message text.");
        }
        previousEnd = end;
      }
      if (!checkChips) throw new ToolError("failed", "Model chips aren't available here.");
      await checkChips(tx);
    }
    const resolved = await resolveMentions(tx, caller, r, writer.author, writer.person?.personId, input.mentions);
    if (writer.author === "agent" && (await agentSends(tx, clock, caller.keyId)) >= AGENT_PER_MINUTE) {
      throw new ToolError("invalid", `This key wrote ${AGENT_PER_MINUTE} chat messages in the last minute.`, "Wait a minute, and put what you have in one message.");
    }
    await ensureChat(tx, clock, r);
    // Only a lead message of this chat, or the person's own (the hub's `repliedIn`), is answered; any other names
    // nothing, and the text goes as it is. A tap on a check-in offer's button answers that offer, so the lead reads
    // what the person said yes to.
    const [signedOut, stored, tap, repliedExplicit, attRefs] = await together(
      // The person's key ended while this call was on its way: signed in again, they may have sent it again already.
      writer.author === "human" && !fromInbox ? tx`select 1 from agent_keys where key_id = ${caller.keyId} and revoked_ms is not null` : Promise.resolve([]),
      // Looked up again now the chat is locked: the call it repeats may have been storing it meanwhile.
      input.again === true ? bySender(tx, r, caller, input.clientRequestId, true) : Promise.resolve(undefined),
      writer.author === "human" && input.replyTo === undefined ? offerTapped(tx, r, input.text) : Promise.resolve(undefined),
      input.replyTo ? byId(tx, input.replyTo.messageId) : Promise.resolve(undefined),
      ids.length > 0 ? p.attachments.refs(tx, ids) : Promise.resolve([]),
    );
    if (signedOut.length > 0) throw new ToolError("forbidden", "This key is signed out of the workspace, so the message wasn't sent.", "Sign in again, then send it again.");
    // Also under the lock, so of two messages with the same file from before signing in again only one takes it.
    if (ids.length > 0 && !stored) await p.attachments.check(tx, caller, ids, clock.now(), fromInbox);
    const replied = input.replyTo ? repliedExplicit : tap?.message;
    const asked = input.replyTo ?? tap?.replyTo;
    const replyTo = asked && replied && same(replied.projectRef, r) && answerable(replied, writer.author, writer.person?.personId) ? asked : undefined;
    if (!fromInbox && !stored && replyTo && writer.author === "human") {
      const item = `${replyTo.messageId}.${replyTo.part}`;
      const [taken] = await tx`select 1 from chat_inbox_answers where machine_id = ${r.machineId} and project_id = ${r.projectId} and item = ${item} and state not in ('undone', 'dismissed')`;
      if (taken) throw answered();
    }
    const added = stored ? { message: stored, created: false } : await add(
      tx,
      clock,
      r,
      {
        author: writer.author,
        text: input.text,
        attachments: attRefs,
        skills: input.skills ?? [],
        chips: input.chips,
        request,
        by: writer.by,
        ...(writer.person ? { person: writer.person } : {}),
        ...(writer.client ? { client: writer.client } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(fromInbox ? { inbox: true as const } : {}),
        ...(resolved.mentions ? { mentions: resolved.mentions } : {}),
        delivery: "queued",
        held: true,
      },
      undefined,
      { locked: true, projectTitle: project.title },
    );
    createdNow = added.created;
    if (added.created) {
      if (ids.length > 0) await p.attachments.claim(tx, ids, r);
      if (resolved.notifyPeople.length > 0) await announceMention(tx, clock, r, added.message, writer.person, writer.by, resolved.notifyPeople);
      if (writer.author === "human") {
        await noteFirst(tx, service, "message", { ...(writer.person ? { personId: writer.person.personId } : {}), atMs: clock.now() });
      }
    }
    message = added.message;
  }
  let leadWaiting: string | undefined;
  if (createdNow) {
    // Just inserted held with a fresh clientRequestId: deliver and check machine availability together.
    const [, away] = await together(
      p.leads.deliver(tx, r, message, { now, ...(tz !== undefined ? { tz } : {}) }),
      message.delivery === "queued" ? machineAway(tx, clock, p, r, message.person?.personId) : Promise.resolve(undefined),
    );
    leadWaiting = away;
  } else if (await isHeld(tx, message)) {
    if (!(await handedOn(tx, message))) await p.leads.deliver(tx, r, message, { now, ...(tz !== undefined ? { tz } : {}) });
    if (message.delivery === "queued") leadWaiting = await machineAway(tx, clock, p, r, message.person?.personId);
  }
  await told(tx, clock, p, r, createdNow ? { message } : undefined);
  // Deliver `@bot` mentions to each mentioned bot's lead as the person's own word, idempotently by origin message id.
  if (writer.author === "human" && message.mentions) {
    for (const m of message.mentions) {
      if (m.kind !== "bot") continue;
      await deliverBotMention(call, r, project.title, message, { machineId: m.machineId, projectId: m.projectId }, writer, now, tz);
    }
  }
  return { message, ...(leadWaiting === undefined ? {} : { leadWaiting }), next: "The lead's reply arrives as chat.message events; read the chat with chat_history." };
}

/**
 * Delivers a person's `@bot` mention from `from`'s chat to `to`'s chat and lead as the person's own word
 * (`author: "human"` with `mentionFrom`), idempotent per origin message.
 */
async function deliverBotMention(
  run: Pick<Call, "tx" | "clock" | "service">,
  from: ProjectRef,
  fromTitle: string,
  origin: ChatMessage,
  to: ProjectRef,
  writer: Writer,
  now: boolean,
  tz: string | undefined,
): Promise<void> {
  if (same(from, to)) return;
  const { tx, clock, service } = run;
  const p = ports(service);
  const source = `mention:${from.machineId}/${from.projectId}:${origin.messageId}`;
  let copy = await bySource(tx, to, source);
  if (!copy) {
    const [target] = await tx<{ archived_ms: string | null }[]>`
      select s.archived_ms from projects p
      left join project_settings s on s.team_id = p.team_id and s.machine_id = p.machine_id and s.project_id = p.project_id
      where p.machine_id = ${to.machineId} and p.project_id = ${to.projectId}`;
    if (!target || target.archived_ms !== null) return;
    await ensureChat(tx, clock, to);
    const copiedAttachments = await p.attachments.copyFor(
      tx,
      clock,
      (origin.attachments ?? []).map((a) => a.attachmentId),
      to,
    );
    const added = await add(tx, clock, to, {
      author: "human",
      text: origin.text,
      attachments: copiedAttachments,
      skills: origin.skills ?? [],
      chips: origin.chips,
      source,
      by: writer.by,
      ...(writer.person ? { person: writer.person } : {}),
      ...(writer.client ? { client: writer.client } : {}),
      ...(origin.mentions && origin.mentions.length > 0 ? { mentions: origin.mentions } : {}),
      mentionFrom: {
        machineId: from.machineId,
        projectId: from.projectId,
        title: fromTitle,
        messageId: origin.messageId,
      },
      delivery: "queued",
      held: true,
    });
    if (!added.created) await p.attachments.dropRows(tx, copiedAttachments.map((a) => a.attachmentId));
    copy = added.message;
  }
  if (await isHeld(tx, copy)) {
    if (!(await handedOn(tx, copy))) await p.leads.deliver(tx, to, copy, { now, ...(tz !== undefined ? { tz } : {}) });
  }
  await told(tx, clock, p, to);
}

export async function chatHistory({ tx, caller, clock, service }: Call, input: ChatHistoryInput): Promise<ChatHistoryOutput> {
  const r = input.projectRef;
  requireRole(caller, "read", r.machineId);
  if (input.around !== undefined && (input.before !== undefined || input.after !== undefined)) throw new ToolError("invalid", "around reads a page of its own: give it without before or after.");
  if (input.around !== undefined && input.waiting) throw new ToolError("invalid", "around reads a page of its own: give it without waiting.");
  const p = ports(service);
  const limit = Math.min(Math.max(input.limit ?? 50, 1), CHAT_PAGE_MAX);
  // Around a message (a search's hit, a pin): it, half the page before it and the rest after.
  const back = Math.floor((limit - 1) / 2);
  const read = async () => {
    if (input.waiting) return await waitingPage(tx, r, input.before, input.after, limit);
    if (input.around === undefined) return await page(tx, r, input.before, input.after, limit);
    const seq = await seqIn(tx, r, input.around);
    if (seq === undefined) throw new ToolError("not_found", `${input.around} is not a message of this chat.`, "Use a messageId from this bot's chat.");
    return await around(tx, r, seq, back, limit - 1 - back);
  };
  // An opened chat is only read: whether the project and its chat are there, its page and its state go out together
  // in one round trip, and nothing is locked. Only a chat's first open writes (its past read in, its words marked to
  // be filled, ./find.ts), and its page and state are read again after.
  const canPipelineState = p.leads.workingMany !== undefined && input.around === undefined;
  const [[meta], working, first, pipelinedState] = await together(
    tx<{ exists: boolean; made: boolean; filled: boolean; said: string | null }[]>`
      select exists (select 1 from projects where machine_id = ${r.machineId} and project_id = ${r.projectId}) as exists,
             exists (select 1 from chat_projects where machine_id = ${r.machineId} and project_id = ${r.projectId} and history_ms is not null) as made,
             exists (select 1 from chat_find_filled where machine_id = ${r.machineId} and project_id = ${r.projectId}) as filled,
             (select said from chat_said where machine_id = ${r.machineId} and project_id = ${r.projectId}) as said`,
    canPipelineState ? Promise.resolve(false) : p.leads.working(tx, r),
    read(),
    canPipelineState ? chatStates(tx, clock, [r]).then((rows) => rows[0]) : Promise.resolve(undefined),
  );
  const exists = meta?.exists ?? false;
  const made = meta?.made ?? false;
  const filled = meta?.filled ?? false;
  let got = first;
  let s = pipelinedState;
  if (exists && (!made || !filled)) {
    await ensureChat(tx, clock, r);
    // A chat from before its words were kept starts filling them as it is opened (./find.ts).
    await filling(tx, r);
    if (!made) {
      got = await read();
      s = undefined;
    }
  }
  // A project that isn't there has an empty chat, and nothing is written for it.
  if (!exists && s && s.leadWorking) s = undefined;
  if (!s) {
    const isLatestPage = !input.waiting && input.before === undefined && input.after === undefined && input.around === undefined;
    const leadWorking = exists ? (canPipelineState ? await p.leads.working(tx, r) : working) : false;
    s = await state(tx, clock, r, leadWorking, isLatestPage ? { message: got.messages.at(-1) } : undefined);
  }
  if (exists) await tellState(tx, clock, s, false, made ? (meta?.said ?? null) : undefined);
  return { messages: got.messages, moreBefore: got.moreBefore, moreAfter: got.moreAfter, state: cardsFor(caller, s) };
}

/** A stop speaks for the person, so only a person's device (a human key) may make one. */
function stopCaller(caller: Caller, tool: string, r: ProjectRef): void {
  requireHuman(caller, tool);
  requireRole(caller, "operate", r.machineId);
}

/** A Stop its lead's machine didn't confirm (fleetd's `NOT_STOPPED`): the lead may still be working. */
const NOT_STOPPED = "Couldn't stop it, it's still working.";

/** What a stop did, in the chat's words. */
function stopWords(s: Stopped): { any: boolean; text: string } {
  if (s.lead !== undefined) return stopLine(s.lead, s.cancelled, s.left, s.offTrain);
  const rest = stopLine(false, s.cancelled, s.left, s.offTrain);
  return { any: rest.any, text: rest.any ? `${NOT_STOPPED} ${rest.text}` : NOT_STOPPED };
}

/**
 * The line a Stop keeps in the chat, which it gives back, and its row in the audit log: who pressed it, and whether the
 * bot stopped (the hub's `keepStop`).
 */
async function keepStop(tx: Tx, clock: Clock, r: ProjectRef, { name, person }: Presser, { lead, cancelled }: Stopped): Promise<string> {
  const [at] = await tx<{ several: boolean; bot: string | null }[]>`select
    (select count(*) > 1 from (select 1 from people where removed_ms is null limit 2) here) as several,
    (select data ->> 'title' from projects where machine_id = ${r.machineId} and project_id = ${r.projectId}) as bot`;
  const text = stopKept(at?.several ? (person?.name ?? "Someone") : "You", lead, cancelled);
  await add(tx, clock, r, { author: "system", stop: true, text, ...(person ? { person } : {}) });
  const bot = at?.bot ? `the bot "${at.bot}"` : "a bot";
  await audit(tx, clock, {
    kind: "bot.stopped",
    actor: person ? { kind: "person", personId: person.personId } : { kind: "agent", name },
    bot: r,
    target: at?.bot ?? "a bot",
    outcome: lead === undefined ? "failed" : "ok",
    summary: lead === undefined ? `Tried to stop ${bot}, which went on working` : `Stopped ${bot}`,
  });
  return text;
}

/**
 * Every Stop is recorded here, in the transaction that finishes it: who pressed it (`by`), whether the lead stopped
 * (`stopped.lead`: undefined when its machine never said so) and how many agents. One that failed doesn't end the wait
 * on the person's message, and is no `stop`: whatever reads those takes the lead as stopped.
 */
export async function recordStop(tx: Tx, clock: Clock, r: ProjectRef, by: Presser, stopped: Stopped, source?: string): Promise<ChatMessage> {
  const words = stopWords(stopped);
  const kept = words.any || stopped.lead === undefined ? await keepStop(tx, clock, r, by, stopped) : undefined;
  // With nothing to say beyond the kept line, the status has its words, and the apps show them once (`keptStop`).
  const text = kept !== undefined && words.text === stopWords({ ...stopped, left: 0, offTrain: [] }).text ? kept : words.text;
  if (stopped.lead === undefined) return (await recordActivity(tx, clock, r, { kind: "lead", tone: "warning", label: text, text, source })).message;
  const { message } = await recordActivity(tx, clock, r, { kind: "stop", label: text, text, source, endsWait: true });
  // Read as an activity's own by ./activity.ts `stoppedAfter` alone.
  if (stopped.only !== undefined) await tx`update chat_activity set data = data || ${{ only: stopped.only }}::jsonb where 'm' || n = ${message.messageId}`;
  return message;
}

/** The one stop behind both tools, waited for with no transaction held. Throws, once all of it is written, when the lead may still work. */
async function stopNow({ caller, team, clock, service }: Omit<Call, "tx">, r: ProjectRef, reason: string | undefined, source?: string): Promise<{ message: ChatMessage; stopped: Stopped; any: boolean; text: string }> {
  const by: Presser = { keyId: caller.keyId, name: caller.name, ...(caller.person ? { person: caller.person } : {}) };
  let message!: ChatMessage;
  const stopped = await ports(service).leads.stop(service, team, r, by, reason, async (tx, done, missed) => {
    // Pressed again after one that failed, the same request tries again: only a Stop that worked keeps its source.
    message = await recordStop(tx, clock, r, by, done, done.lead === undefined ? missed : source);
    await told(tx, clock, ports(service), r);
  });
  const words = stopWords(stopped);
  if (stopped.lead === undefined) throw new ToolError("failed", words.text, "Press Stop again. If it keeps working, check that its computer is online.");
  return { message, stopped, ...words };
}

/** `chat_stop`: the chat's Stop. The same clientRequestId returns the status it recorded and stops nothing again. */
export const chatStop = outside<"chat_stop">(async (call, input: ChatStopInput): Promise<ChatStopOutput> => {
  const { caller, team, clock, service } = call;
  const r = input.projectRef;
  stopCaller(caller, "chat_stop", r);
  const source = `stop:${caller.keyId}:${input.clientRequestId}`;
  const stored = await service.db.transaction(team, async (tx) => {
    await ensureChat(tx, clock, r);
    return (await activityBySource(tx, r, source)) ?? (await bySource(tx, r, source));
  });
  if (stored) return { message: stored, stopped: !/^Nothing (was running|stopped)\./.test(stored.text), summary: stored.text };
  const { message, any } = await stopNow(call, r, undefined, source);
  return { message, stopped: any, summary: message.text };
});

/**
 * `chat_start_now`: the chat's Try again while the lead's computer starts (the hub's chat flow `startNow`): a start
 * waiting between tries (a hosted lead's) tries again now. `started` false when none waited: the bot has no lead, its
 * lead's run isn't starting, or its machine isn't linked.
 * Asked of the machine with no transaction held.
 */
export const chatStartNow = outside<"chat_start_now">(async ({ caller, team, service }, input: ChatStartNowInput): Promise<ChatStartNowOutput> => {
  const r = input.projectRef;
  stopCaller(caller, "chat_start_now", r);
  const lead = await service.db.transaction(team, async (tx) => {
    // On the machine its thread runs on: its bot's, or fleetd's computers while that machine is down.
    const [row] = await tx<{ thread_id: string; on: string }[]>`
      select thread_id, coalesce(thread_machine, machine_id) as on from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
    if (!row) return undefined;
    // A start waits only while the lead's run hasn't gone into claude yet (still queued or starting, as its machine
    // last said), and only a linked machine runs it now: otherwise nothing is asked of it, nor waited on.
    const run = await tracked(tx, { machineId: row.on, threadId: row.thread_id });
    if (run?.activeRunId === undefined || !run.activeRunStarting) return undefined;
    return (await ports(service).link.state(tx, row.on))?.linked ? { machineId: row.on, threadId: row.thread_id } : undefined;
  });
  // Nothing waiting is said plainly, never as a retry started.
  const nothing = { started: false, next: "Nothing to retry." };
  if (lead === undefined) return nothing;
  try {
    await executors(service).call(team, lead.machineId, "start_now", { op: "start_now", sessionId: lead.threadId }, READ_TIMEOUT_MS);
    return { started: true };
  } catch (error) {
    if (error instanceof ExecutorError && error.kind === "thread_not_found") return nothing;
    throw error instanceof ExecutorError ? fromExecutor(error) : error;
  }
});

/** `project_stop`: the same stop, with counts. The lead hears it; the lead and the chat stay. */
export const projectStop = outside<"project_stop">(async (call, input: ProjectStopInput): Promise<ProjectStopOutput> => {
  const r = input.projectRef;
  stopCaller(call.caller, "project_stop", r);
  await call.service.db.transaction(call.team, (tx) => ensureChat(tx, call.clock, r));
  const { message, stopped, text } = await stopNow(call, r, input.reason);
  return { cancelled: stopped.cancelled, message, summary: text, next: "Tell the lead in the chat what to do next.", stopped: stopped.orders };
});

/** Questions `asked` were dismissed: the chat waits for less, and the lead is told. */
export async function asksDismissed(tx: Tx, clock: Clock, service: Service, r: ProjectRef, asked: string[]): Promise<void> {
  if (asked.length === 0) return;
  await told(tx, clock, ports(service), r);
  await addJob(tx, LEAD_WAKE_JOB, { projectRef: r, line: "event", text: dismissedAskWake(...asked) });
}

export async function chatAskDismiss({ tx, caller, clock, service }: Call, input: ChatAskDismissInput): Promise<{ ok: true }> {
  requireHuman(caller, "chat_ask_dismiss");
  const { projectRef, messageId, part, through } = input;
  requireRole(caller, "operate", projectRef.machineId);
  const dismissed = (asked: string[]) => asksDismissed(tx, clock, service, projectRef, asked);
  if (messageId === undefined || part === undefined) {
    if (through === undefined || messageId !== undefined || part !== undefined) {
      throw new ToolError("invalid", "Give messageId and part for one question, or through for every question up to it.");
    }
    const person = await me(tx, caller);
    const asked = await dismissQuestions(tx, clock, projectRef, through, person);
    if (asked.length === 0) {
      // What still waits is no question they had: say so, rather than that the chat is done with.
      const { needsYou, needsYouFor } = await state(tx, clock, projectRef, false);
      if (needsYou && (needsYouFor === undefined || person === undefined || needsYouFor.includes(person))) {
        throw new ToolError("invalid", "What waits there can’t be dismissed from the list. Open the chat to see it.");
      }
    }
    await dismissed(asked);
    return { ok: true };
  }
  const message = await byId(tx, messageId);
  if (!message || !same(message.projectRef, projectRef)) throw new ToolError("not_found", `No message ${messageId} in this chat.`);
  // One that asks nothing any more (dismissed on another device a moment ago) is no mistake: there is nothing left to do.
  if (message.author !== "lead" || message.state !== "final" || message.history !== undefined || part >= (message.parts?.length ?? 1)) {
    throw new ToolError("invalid", "Pick a question from this chat.");
  }
  await dismissed(await dismissAsk(tx, clock, message, part));
  return { ok: true };
}

/** The person has seen a nudge's message, or dismissed it. */
export async function nudgeClear({ tx, caller, clock, service }: Call, input: ChatNudgeClearInput): Promise<{ ok: true }> {
  requireHuman(caller, "chat_nudge_clear");
  const r = input.projectRef;
  requireRole(caller, "operate", r.machineId);
  const message = await byId(tx, input.messageId);
  if (!message || !same(message.projectRef, r)) throw new ToolError("not_found", `No message ${input.messageId} in this chat.`);
  if (await clearNudge(tx, clock, message, input.dismissed === true ? "dismissed" : "seen")) await told(tx, clock, ports(service), r);
  return { ok: true };
}

/** What a project's agents wrote to each other (the hub's steer/dm.ts `list`), newest first. */
export async function agentMessages({ tx, caller }: Call, input: AgentMessagesInput): Promise<AgentMessagesOutput> {
  const r = input.projectRef;
  if (!allows(caller, "read", r.machineId)) throw unknownProject(r);
  const page = await agentMessagesOf(tx, r, input.taskId, input.before, input.limit ?? 50, true);
  return { ...page, ...(page.more ? { next: "Older ones remain: call again with before, the id of the oldest here." } : {}) };
}

/** The project's agent messages (only those `taskId` sent or got, with one) older than `before`, newest first: the lead call reads them too. */
export async function agentMessagesOf(tx: Tx, r: ProjectRef, taskIdOf: string | undefined, beforeOf: string | undefined, limit: number, app = false): Promise<{ messages: AgentMessage[]; more: boolean; total: number }> {
  const before = beforeOf !== undefined && /^M[1-9][0-9]{0,15}$/.test(beforeOf) ? Number(beforeOf.slice(1)) : undefined;
  // The project's messages, or those `taskId` sent or got. Count and page sent together with plain predicates.
  const [[countRow], heads] = await together(
    taskIdOf === undefined
      ? tx<{ total: string }[]>`select count(*) as total from agent_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}`
      : tx<{ total: string }[]>`select count(*) as total from agent_messages
          where machine_id = ${r.machineId} and project_id = ${r.projectId}
            and (from_task = ${taskIdOf} or n in (select message_n from agent_message_to where task_id = ${taskIdOf}))`,
    taskIdOf === undefined
      ? before === undefined
        ? tx<{ n: string; from_task: string; from_title: string; text: string; sent_ms: string; to_bot: string }[]>`
            select n, from_task, from_title, text, sent_ms, to_bot from agent_messages
            where machine_id = ${r.machineId} and project_id = ${r.projectId}
            order by n desc limit ${limit + 1}`
        : tx<{ n: string; from_task: string; from_title: string; text: string; sent_ms: string; to_bot: string }[]>`
            select n, from_task, from_title, text, sent_ms, to_bot from agent_messages
            where machine_id = ${r.machineId} and project_id = ${r.projectId} and n < ${before}
            order by n desc limit ${limit + 1}`
      : before === undefined
        ? tx<{ n: string; from_task: string; from_title: string; text: string; sent_ms: string; to_bot: string }[]>`
            select n, from_task, from_title, text, sent_ms, to_bot from agent_messages
            where machine_id = ${r.machineId} and project_id = ${r.projectId}
              and (from_task = ${taskIdOf} or n in (select message_n from agent_message_to where task_id = ${taskIdOf}))
            order by n desc limit ${limit + 1}`
        : tx<{ n: string; from_task: string; from_title: string; text: string; sent_ms: string; to_bot: string }[]>`
            select n, from_task, from_title, text, sent_ms, to_bot from agent_messages
            where machine_id = ${r.machineId} and project_id = ${r.projectId}
              and (from_task = ${taskIdOf} or n in (select message_n from agent_message_to where task_id = ${taskIdOf}))
              and n < ${before}
            order by n desc limit ${limit + 1}`,
  );
  const total = countRow?.total ?? "0";
  const more = heads.length > limit;
  const kept = heads.slice(0, limit);
  const ns = kept.map((h) => h.n);
  const to = ns.length === 0 ? [] : await tx<{ message_n: string; task_id: string; title: string | null; outcome: string; at_ms: string | null; detail: string | null }[]>`
    select message_n, task_id, title, outcome, at_ms, detail from agent_message_to where message_n = any (string_to_array(${ns.join(",")}, ',')::bigint[]) order by message_n, pos`;
  const toBy = new Map<string, AgentMessageRecipient[]>();
  for (const t of to) {
    // An older instance writes delivered without a timestamp. The app cannot render queued;
    // use its pending state with the reason, never its delivered state. Leads see queued directly.
    const queued = t.outcome === "queued" || (t.outcome === "delivered" && t.at_ms === null);
    const detail = app && queued ? "queued for delivery; no receipt yet" : t.detail;
    const rec: AgentMessageRecipient = {
      taskId: t.task_id,
      ...(t.title !== null ? { title: t.title } : {}),
      outcome: (queued ? app ? "held" : "queued" : t.outcome) as AgentMessageRecipient["outcome"],
      ...(t.at_ms !== null ? { at: isoMs(Number(t.at_ms)) } : {}),
      ...(detail !== null ? { detail } : {}),
    };
    const list = toBy.get(t.message_n);
    if (list) list.push(rec);
    else toBy.set(t.message_n, [rec]);
  }
  const messages = kept.map((h): AgentMessage => ({
    id: `M${h.n}`,
    from: { taskId: h.from_task, title: h.from_title },
    text: h.text,
    sentAt: isoMs(Number(h.sent_ms)),
    to: toBy.get(h.n) ?? [],
    // A note to the whole bot: no recipients.
    ...(Number(h.to_bot) === 1 ? { toBot: true } : {}),
  }));
  return { messages, more, total: Number(total) };
}

// What chat hands the leads area (the hub's chat/flow.ts `go`, `deliver`, `stopLead` and `stopAll`): a person's
// message held for the project's lead goes into its session, and a person's Stop stops the lead's turn and the
// project's work. Chat queues each as a job in the transaction that keeps the message or the stop (src/chat/ports.ts):
// `leads.chat_message` and `leads.stop`.
//
// What the hub does in one process, and where it is here:
// - One send at a time per project's chat (`sending`). Here the message's own row: a message that isn't held any more
//   went in already, whichever instance's job sent it, and the write queue takes the same request once.
// - The send itself waits on the machine. Here both jobs are outside jobs: no transaction is held while a lead
//   starts, a turn is interrupted or a node answers.
//
// Chat reaches this area through its `leads` seam, which the area's start fills (`chatLeads`): whether the lead
// works, and what a stop answers at once, are read here in the sender's transaction.
//
// A message's files are placed on the project's machine first (the attachments area's `place`, with no transaction
// open), and their lines end the text the lead reads, as the hub's `filesOf` does.
//
// The skills a message names follow its files, from the artifacts area's skills (the hub's `skillsOf`). A lead due a
// fresh session (./fresh.ts) takes the message as that session's first.
//
// Beyond the hub, whose node keeps its sessions: a lead whose session is dead (./fresh.ts `dead`: gone from
// its machine, failed before it ever started, or refused by its node as unknown) takes the message as a fresh
// session's first too. The write queue hands a refused message back (`onChat`), held and waiting again, to this job.
// One whose lead can't start (a dead one's fresh session, or a first one refused other than for its machine being
// offline, as a bot moved off a removed machine whose repo fleetd can't read) is not shown delivered: it stays held,
// waiting, and the chat says why and what to do, once; the bot's start is tried again by itself, later each time
// (RETRY_FIRST_S doubling up to RETRY_LAST_S), so nobody needs to write again. One try of it per bot (`tryAgain`),
// however many messages wait or Restart lead is pressed: it takes the bot's newest waiting message, so the start it
// makes takes every one along, and a start that goes sends on, now, any message that came while it went. A start that
// found another start of the same lead under way (`START_BUSY`) was refused nothing: it says nothing and its job is
// tried again shortly (BUSY_AGAIN_S). Restart lead of a bot with no lead runs the start itself (`restartWaiting`) and
// says what it came to: started, or why not.
//
// Beyond the hub, which shows a message delivered as it is handed on: one handed to a session waits
// (`queued`, the app's open ring) until a turn of the lead's takes it: the executor's `runStarted`, once the node's
// run left `starting` (its claude took it), never `thread.started`, which a run whose sandbox is still coming up
// raises too (`turnTook`). OpenAI sends instead wait for Seen or completion (mirror.ts). A lead that starts (a new or a
// fresh session) gets, in order, every message for it since the lead last answered (./fresh.ts `unanswered`), not only
// the one that started it, so a message kept by a session that never started, or lost with its machine, isn't lost.
// A message read with no zone of its own (one handed back by the write queue) is stamped in the chat's zone.
import type { ChatMessage, Lead, ProjectRef } from "fleetd/contracts";
import { projectKey } from "fleetd/hub/approvals/request";
import { forLead, quoted } from "fleetd/hub/chat/lead_text";
import { oneLine } from "fleetd/shared/text";
import type { Clock } from "fleetd/shared/clock";
import { stamp } from "fleetd/hub/leads/zone_text";
import { parseMs } from "fleetd/hub/store/time";
import { addJob, eventsFirst, failure, outsideJob, type Run, type Service, together, type Tx } from "../area.ts";
import { place } from "../artifacts/attachments.ts";
import { getSkill } from "../artifacts/skills.ts";
import { descriptionOf } from "fleetd/hub/skills/frontmatter";
import { deadLead, freshDue, freshIfDead, freshIfDue, unanswered, waitingToSwitch, zoneOf } from "./fresh.ts";
import { directPerson, linkedAccepted, scheduleSend, turnRoute } from "./dispatch.ts";
import { recordActivity } from "../chat/activity.ts";
import { told } from "../chat/flow.ts";
import { answerable, byId, held, isHeld, saidWorking, setDelivery, setHeld, setWaitingOn } from "../chat/messages.ts";
import { type Leads, LEADS_PENDING, ports as chatPorts, type Presser, type Stopped } from "../chat/ports.ts";
import { providerOfModel } from "../tasks/model_provider.ts";
import { stopOrder } from "../orders/workstreams.ts";
import { finishDraft } from "../orders/draft_delivery.ts";
import { adoptDrafts, batchedDrafts, legacyDrafts, stopLegacyWrites } from "./legacy_drafts.ts";
import { outsideMessageFooter } from "../plugs.ts";
import { draftReaders, heldForMove } from "../plugs/leads.ts";
import { executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";
import { sendRunId } from "../tasks/executor/sessions.ts";
import { tracked } from "../tasks/executor/store.ts";
import { bindSend, chatOrigin } from "./requester.ts";
import { redelivery } from "./redelivery.ts";
import { finishRecovery, waitingForReply } from "./recovery.ts";
import * as stranded from "../train/stranded.ts";
import { queuedRed } from "../train/main_red.ts";
import { chatRequestId, handedOver, onChat, send as queueSend, withdrawUsage } from "../tasks/queue/index.ts";
import { stopParkedLead } from "../tasks/usage/usage.ts";
import { runBegan } from "../tasks/tasks.ts";
import { inputOf, interruptedBy, interruptedNote, keepInterrupted, sendNowOrigin } from "./interrupted.ts";
import { afterChat, leadGet, leadOfThread, liveFacts, lockWakes, pendingStart, restorePayerWake, resumeSwitchedWake, retryCurrent, type StoredLead, threadOf } from "./lead_wakes.ts";
import { holdStartMessages, settleStartRetry } from "./move_writes.ts";
import { leadOf } from "./leads.ts";
import { IDLE_DUE_JOB, IDLE_DUE_S, leadWorking, leadsWorking, MIRROR_JOB } from "./mirror.ts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { awayForMove } from "./failover.ts";
import { ensureOnOwnMachine } from "./folders.ts";
import { HomeWait, noPlaceOffline, pickForNewLead, pinnedHome, stickyTarget } from "./place.ts";
import { ports } from "./ports.ts";
import { prompts } from "./prompts.ts";
import { commandRan, signInTold } from "./steer.ts";
import { noModelOn, switchOnModel } from "./no_model.ts";
import { endAsked, endedStopped, finishStop, interruptLead, onlyOf, ownOf, type Press, pressed, settleStop } from "./stop.ts";
import { aheadNote, autoStart, startBusy } from "./start.ts";
import { ToolError } from "fleetd/shared/errors";

export const MESSAGE_JOB = "leads.chat_message";
export const STOP_JOB = "leads.stop";
/** The project's live agents cancelled, with no transaction open (a project that was removed). */
export const CANCEL_JOB = "leads.cancel_work";

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

async function settledSignIns(tx: Tx, r: ProjectRef, message: ChatMessage, now: number): Promise<string> {
  if (message.author !== "human" && message.author !== "agent") return "";
  const rows = await tx<{ state: string; domain: string; saved: boolean }[]>`
    select state, data #>> '{secureInput,site,domain}' as domain, data #> '{secureInput,signIn,saved}' is not null as saved
    from requests where project_key = ${projectKey(r)} and kind = 'secret' and state in ('stored', 'withdrawn')
      and data #> '{secureInput,signIn}' is not null
      and (data ->> 'answeredAt')::timestamptz >= to_timestamp(greatest(${now - 3_600_000}::bigint, (
        select created_ms from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
          and seq < ${message.seq} and held = 0 and data ->> 'author' in ('human', 'agent')
          and data -> 'history' is null and data ->> 'delivery' in ('turn', 'steer', 'now')
        order by seq desc limit 1
      )) / 1000.0)
    order by data ->> 'answeredAt' desc, n desc limit 5`;
  return rows.reverse().map(({ state, domain, saved }) => {
    const site = oneLine(domain, 80);
    return state === "stored"
      ? `System: The person filled the sign-in form for ${site}. Submitted${saved ? " and saved to the vault" : ""}; this form is closed.\n\n`
      : `System: The sign-in form for ${site} was withdrawn without being filled.\n\n`;
  }).join("");
}

/** A message whose lead couldn't start is tried again after this, then twice as long each time up to RETRY_LAST_S. */
export const RETRY_FIRST_S = 60;
export const RETRY_LAST_S = 600;

/**
 * The message as its lead reads it, its `files` lines after its text: from the texts its session pinned, or the
 * current ones for a lead it starts.
 */
async function textFor(tx: Tx, r: ProjectRef, message: ChatMessage, tz: string | undefined, threadId: string | undefined, files: string): Promise<string> {
  // Its reads sent together, not a round trip each.
  const [set, to, zone] = await together(
    threadId === undefined ? prompts(tx).current(r) : prompts(tx).forThread(r.machineId, threadId),
    message.replyTo ? byId(tx, message.replyTo.messageId) : Promise.resolve(undefined),
    tz === undefined ? zoneOf(tx, r).then((z) => z.tz) : Promise.resolve(tz),
  );
  const replied = to && same(to.projectRef, r) && answerable(to, message.author, message.person?.personId) ? to : undefined;
  const writer = message.person?.name ?? "the human";
  const when = stamp({ tz: zone, source: "device" }, parseMs(message.createdAt) ?? 0);
  // An outside agent's text: renders with its handle and how to answer it under its words, via `outsideMessageFooter`.
  if (message.author === "agent" && message.lead === undefined) {
    const name = oneLine(message.by ?? "unnamed", 80);
    const footer = outsideMessageFooter(name, message.clientRequestId);
    if (footer !== undefined) return set.render("chat.agent", { agent: name, text: `${quoted(message.text)}\n\n${footer}`, files });
  }
  const text = forLead(set, message, replied, files, writer, when);
  // The person's own message quoted: a `replying` older than the hub's self-reply wording says the lead wrote it
  // ("Replying to your message"), so it reads as theirs. Once `replying` says it itself, this matches nothing.
  return replied?.author === "human" ? text.replace("\n\nReplying to your message at ", "\n\nReplying to their own message at ") : text;
}

/**
 * The skills the person named in the message, for its lead to use (the hub's chat/flow.ts `skillsOf`, its words):
 * this project's or a global one kept in fleetd, else one from the repo's own skill folders.
 */
async function skillsOf(tx: Tx, r: ProjectRef, message: ChatMessage): Promise<string> {
  const names = message.skills;
  if (!names || names.length === 0) return "";
  const lines: string[] = [];
  for (const name of names) {
    const kept = (await getSkill(tx, "project", r, name)) ?? (await getSkill(tx, "global", undefined, name));
    lines.push(kept ? `- fleetd:${name} (${kept.scope === "project" ? "this bot's" : "a global"} skill): ${descriptionOf(kept.text)}` : `- fleetd:${name} (from the repo's .agents/skills or .claude/skills)`);
  }
  return `\n\nSkills the human named: use each with the Skill tool, or name it in an agent's brief. One added since your session started isn't in your skill list yet: read $FLEETD_SKILLS_DIR/<name>/SKILL.md instead.\n${lines.join("\n")}`;
}

/** Why the node refused the message to the lead's session (the write queue's `onChat`): unknown, it has no session. */
type Refused = { threadId: string; unknown: boolean; why: string };

/**
 * A lead's first message when it starts: every message for it since it last answered (`unanswered`), oldest first,
 * then `message` with its files; each with the current texts. Those earlier ones name their files by id.
 */
async function firstOf(tx: Tx, r: ProjectRef, message: ChatMessage, earlier: ChatMessage[], tz: string | undefined, files: string): Promise<string> {
  // Each message's text read together, not one message after another.
  const texts = await together<string[]>(...earlier.map((m) => earlierText(tx, r, m, tz)), textFor(tx, r, message, tz, undefined, files));
  return texts.join("\n\n");
}

/** An earlier message as a lead's first message reads it, its files named by id (then `more`). */
function earlierText(tx: Tx, r: ProjectRef, m: ChatMessage, tz: string | undefined, more = ""): Promise<string> {
  const named = (m.attachments ?? []).map((f) => `${f.attachmentId} "${f.name}"`);
  return textFor(tx, r, m, tz, undefined, (named.length === 0 ? "" : `\n\nAttached (save one with attachment_read): ${named.join(", ")}`) + more);
}

/** A message as a lead that moved off fleetd's computers reads it: its files named by id, then the
 * skills the person named in it, as its send to the lead had them. */
export async function movedTextOf(tx: Tx, r: ProjectRef, m: ChatMessage): Promise<string> {
  return await earlierText(tx, r, m, (await zoneOf(tx, r)).tz, await skillsOf(tx, r, m));
}

/** Messages a lead's first message reads again (./failover.ts `carried`), oldest first, each as `firstOf` reads them. */
export async function textsOf(tx: Tx, r: ProjectRef, messages: ChatMessage[]): Promise<string> {
  const tz = (await zoneOf(tx, r)).tz;
  return (await together<string[]>(...messages.map((m) => earlierText(tx, r, m, tz)))).join("\n\n");
}

/**
 * The message, and the earlier ones it took along, went in as a new lead session's first: no longer held, waiting
 * until the session's turn takes them. The chat's other kept messages follow it to that lead, oldest first, unless
 * already on their way; one whose own try waited for later (a start refused before it) goes now, not at that try.
 */
async function startedWith(service: Service, team: string, r: ProjectRef, message: ChatMessage, earlier: ChatMessage[]): Promise<Delivered> {
  return await service.db.transaction(team, async (tx) => {
    const entered = new Set([...earlier, message].map((item) => item.messageId));
    for (const kept of await held(tx, r)) {
      if (entered.has(kept.messageId)) {
        if (kept.waitingOn) await setWaitingOn(tx, service.clock, kept, undefined);
        await setHeld(tx, kept, false);
        continue;
      }
      await tx`update jobs set due_at = now() where kind = ${MESSAGE_JOB} and data ->> 'messageId' = ${kept.messageId} and due_at > now() and (leased_until is null or leased_until < now())`;
      const [going] = await tx`select 1 from jobs where kind = ${MESSAGE_JOB} and data ->> 'messageId' = ${kept.messageId} limit 1`;
      if (!going) await chatPorts(service).leads.deliver(tx, r, kept, { now: false });
    }
    return { kind: "started", with: earlier.length + 1 };
  });
}

/** A try of a held message again later: its job's data, in how many seconds, and the job that asks (not counted). */
type Retry = { data: Record<string, unknown>; inS: number; self?: string };

/**
 * The bot's start is tried again later (`retry`), by one job of the bot's at a time: a refused start of another of its
 * messages, or a Restart's, finds that job there and adds none, as its try takes every message waiting (`deliverHeld`).
 */
async function tryAgain(tx: Tx, r: ProjectRef, retry: Retry): Promise<void> {
  const [loop] = await tx`select 1 from jobs where kind = ${MESSAGE_JOB} and data -> 'projectRef' ->> 'machineId' = ${r.machineId}
    and data -> 'projectRef' ->> 'projectId' = ${r.projectId} and data ->> 'retryS' is not null
    and data ->> 'messageId' = ${retry.data.messageId}
    and job_id::text <> ${retry.self ?? ""} limit 1`;
  if (!loop) await addJob(tx, MESSAGE_JOB, retry.data, retry.inS);
}

/**
 * The message didn't reach the lead: it stays held and waiting (never shown delivered), and the chat says why and when
 * it goes in, once. A held message goes in again when its machine links (src/chat/follow.ts), with the message that
 * starts a fresh lead (`startedWith`), and, given `retry`, by the bot's try again (`tryAgain`).
 */
async function notDelivered(service: Service, team: string, r: ProjectRef, message: ChatMessage, why: string, then: string, retry?: Retry): Promise<void> {
  const { clock } = service;
  const said = why.trim().replace(/[.\s]+$/u, "");
  console.warn(`chat: a message of ${r.projectId} didn't reach its lead: ${said}`);
  await service.db.transaction(team, async (tx) => {
    if (!(await isHeld(tx, message, true))) return;
    await setDelivery(tx, clock, message, "queued", said.startsWith("Waiting for ") ? `${said}.` : undefined);
    const text = said.startsWith("Waiting for ") ? `${said}.` : `Your message didn't reach the lead: ${said}. It is kept and goes in ${then}.`;
    // The reason stays under the message until its lead works or the person writes again: until then nobody is thinking.
    // One that waits for another account says so on the message itself (`setDelivery`).
    const shown = said.startsWith("Waiting for ") ? { label: "Message waiting for lead", detail: text } : { label: text, endsWait: true as const };
    await recordActivity(tx, clock, r, { kind: "lead", tone: "warning", ...shown, text, source: `lead_gone:${message.messageId}` });
    if (retry) await tryAgain(tx, r, retry);
  });
}

/** How soon a message whose start found another start of its lead under way is tried again, saying nothing. */
export const BUSY_AGAIN_S = 15;

/** What a held message's try came to (`deliverHeld`). */
export type Delivered =
  /** Gone, or it went in already. */
  | { kind: "none" }
  /** Into the session of the lead it has. */
  | { kind: "sent" }
  /** A lead started with it, `with` messages in all. */
  | { kind: "started"; with: number }
  /** Another start of its lead was under way: tried again shortly, nothing said. */
  | { kind: "busy" }
  /** It waits: its lead's machine offline, or its start refused (the chat says why). */
  | { kind: "waits"; error: ToolError };

/** The job's data: the held message, and what an earlier try of it left for this one. */
type MessageData = { projectRef: ProjectRef; messageId: string; now?: boolean; tz?: string; refused?: Refused; retryS?: number };

/** `leads.chat_message`: a held message into its lead's session, starting the lead when it has none or its session is dead. */
export const chatMessage = outsideJob(async ({ team, service }, job) => {
  await deliverHeld(service, team, job.data as MessageData, job.jobId);
});

/**
 * A held message into its lead's session, starting the lead when it has none or its session is dead, and what that came
 * to; what the job runs, and Restart lead (`restartWaiting`) with no job. `self`: the job that runs it. A try
 * again of the bot's start (`retryS`) takes the bot's newest waiting message, so that start takes every one along.
 */
export async function deliverHeld(service: Service, team: string, d: MessageData, self?: string): Promise<Delivered> {
  const { projectRef: r, now, tz, refused, retryS } = d;
  const { db, clock } = service;
  const read = await db.transaction(team, async (tx) => {
    const [message, lead, home] = await together(
      byId(tx, d.messageId).then(async (m) => (m && (await isHeld(tx, m)) ? m : undefined)),
      leadGet(tx, r),
      pinnedHome(tx, r).catch((error: unknown) => {
        if (error instanceof HomeWait) return error;
        throw error;
      }),
    );
    // Gone, or it went in already.
    if (!message) return undefined;
    if (!same(message.projectRef, r)) {
      if (self) await addJob(tx, MESSAGE_JOB, { ...d, projectRef: message.projectRef });
      return undefined;
    }
    const newest = retryS === undefined || now || lead ? undefined : (await held(tx, r)).at(-1);
    const chosen = newest && directPerson(newest) === directPerson(message) ? newest : message;
    const waitingOn = home instanceof HomeWait && home.code === "machine_offline" ? r.machineId : undefined;
    if (home && waitingOn !== chosen.waitingOn) await setWaitingOn(tx, clock, chosen, waitingOn);
    // With no lead yet, its start says so (./start.ts); a lead's session would only fail for want of a login.
    const switchedOff = lead !== undefined && (await noModelOn(tx, r));
    return { message: chosen, lead, home, switchedOff };
  });
  if (!read) return { kind: "none" };
  const { message } = read;
  const messageId = message.messageId;
  if (read.home instanceof HomeWait) {
    if (read.home.code !== "machine_offline") await notDelivered(service, team, r, message, read.home.message, "once that is off");
    return { kind: "waits", error: read.home };
  }
  if (read.switchedOff) return { kind: "waits", error: switchOnModel() };
  // Refused by the lead's session for another reason than its node not knowing it: the chat says why.
  if (refused && !refused.unknown && read.lead?.threadId === refused.threadId) {
    await notDelivered(service, team, r, message, refused.why, "when its machine links again");
    return { kind: "waits", error: new ToolError("failed", refused.why) };
  }
  // Check early whether an existing lead is dead or due a fresh session so attachments go to its replacement machine.
  const unknownThread = refused?.unknown === true ? refused.threadId : undefined;
  const gone = read.lead && (await db.transaction(team, (tx) => deadLead(tx, service, r, unknownThread)));
  const dueFresh = read.lead && !gone && (await db.transaction(team, (tx) => freshDue(tx, service, clock, r)));
  // Its files on the machine where the lead runs (or will run), as the lines the lead reads after its text. Before
  // placing attachments on a machine other than `r.machineId`, ensure the target project/checkout is registered there so
  // `put_file` doesn't fail with `no project <id> on this machine`.
  const ids = (message.attachments ?? []).map((a) => a.attachmentId);
  let placeOn = r.machineId;
  if (ids.length > 0) {
    placeOn = await db.transaction(team, async (tx) => {
      if (read.lead) {
        if (!gone && !dueFresh) return threadOf(read.lead).machineId;
        try {
          return await stickyTarget(tx, clock.now(), read.lead);
        } catch {
          return threadOf(read.lead).machineId;
        }
      }
      try {
        return await pickForNewLead(tx, clock.now(), r);
      } catch {
        return r.machineId;
      }
    });
    if (placeOn !== r.machineId) {
      if (placeOn === RUNNER_ID) {
        await db.transaction(team, (tx) =>
          tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, repo_name, node_project_id, workspace_root, updated_ms)
            select ${r.machineId}, ${r.projectId}, ${RUNNER_ID}, '', ${r.projectId}, coalesce(data ->> 'workspaceRoot', ''), ${clock.now()}
            from projects where machine_id = ${r.machineId} and project_id = ${r.projectId}
            on conflict (team_id, bot_machine_id, bot_project_id, run_machine_id, repo_name) do nothing`,
        );
      } else {
        await ensureOnOwnMachine(service, team, r, placeOn, { ownOnly: true }).catch((error: unknown) =>
          console.warn(`chat: ${team}: target setup on ${placeOn} before placing attachments of ${r.projectId} failed: ${failure(error)}`),
        );
      }
    }
  }
  const placed = ids.length === 0 ? [] : await place(service, team, ids, r, "chat", undefined, placeOn);
  const attached = placed.length === 0 ? "" : `\n\nAttached:\n${placed.join("\n")}`;
  // A message naming no skill opens no transaction for them.
  const files = attached + ((message.skills ?? []).length === 0 ? "" : await db.transaction(team, (tx) => skillsOf(tx, r, message)));
  // With no lead, the messages kept for it since it last answered are read with the text: its start takes them along.
  const [text, kept] = await db.transaction(team, (tx) =>
    together(textFor(tx, r, message, tz, read.lead?.threadId, files), read.lead ? Promise.resolve([]) : unanswered(tx, r, message)),
  );
  // Its job again, later each time: the line says so once, and nobody needs to write again.
  const inS = Math.min(retryS ?? RETRY_FIRST_S, RETRY_LAST_S);
  const again = (more: Record<string, unknown> = {}): Retry => ({
    data: { projectRef: r, messageId, ...(now ? { now } : {}), ...(tz === undefined ? {} : { tz }), ...more, retryS: Math.min(inS * 2, RETRY_LAST_S) },
    inS,
    ...(self === undefined ? {} : { self }),
  });
  // Another start of its lead under way: no line, as nothing was refused; it is tried again shortly, and goes into the
  // lead that start brings, or says why that one didn't come.
  const busy = async (): Promise<Delivered> => {
    console.info(`chat: a message of ${r.projectId} waits on another start of its lead; tried again in ${BUSY_AGAIN_S} s`);
    await db.transaction(team, (tx) => addJob(tx, MESSAGE_JOB, { ...d, messageId }, BUSY_AGAIN_S));
    return { kind: "busy" };
  };
  // A lead whose session is dead takes the message as a fresh session's first, with the current texts, never its dead
  // thread; one that can't start leaves the message waiting, and the chat says why.
  if (gone) {
    console.info(`chat: ${team}: the lead of ${r.projectId} is gone (${gone.why}); a fresh one starts with the message`);
    const earlier = await db.transaction(team, (tx) => unanswered(tx, r, message));
    const first = await db.transaction(team, (tx) => firstOf(tx, r, message, earlier, tz, files));
    let fresh: Lead | undefined;
    try {
      fresh = await freshIfDead(service, team, r, first, unknownThread, earlier.map((m) => m.messageId), chatOrigin(r, [...earlier, message]));
    } catch (error) {
      if (startBusy(error)) return await busy();
      const reason = error instanceof Error ? error.message : String(error);
      const why = reason.startsWith("Waiting for ") ? reason : `the lead couldn't start: ${reason}`;
      await notDelivered(service, team, r, message, why, "by itself: fleetd tries again to start the lead", again(refused ? { refused } : {}));
      return { kind: "waits", error: error instanceof ToolError ? error : new ToolError("failed", error instanceof Error ? error.message : String(error)) };
    }
    if (fresh) return await startedWith(service, team, r, message, earlier);
  }
  // A lead due a fresh session takes the message as its first, with the current texts.
  let refreshFailure: string | undefined;
  if (dueFresh) {
    const first = await db.transaction(team, (tx) => textFor(tx, r, message, tz, undefined, files));
    const fresh = await freshIfDue(service, team, r, first, chatOrigin(r, [message])).catch((error: unknown) => {
      refreshFailure = error instanceof Error ? error.message : String(error);
      console.warn(`chat: the fresh lead of ${r.projectId} not started: ${refreshFailure}`);
      return undefined;
    });
    if (fresh) return await startedWith(service, team, r, message, []);
  }
  if (!read.lead) {
    // The messages end the lead's first message, so its first turn answers them: the earlier ones kept for it, then this.
    const earlier = kept;
    const first = earlier.length === 0 ? text : await db.transaction(team, (tx) => firstOf(tx, r, message, earlier, tz, files));
    // This job read the lead a moment ago and there was none: the start looks again under the lease, not before it.
    const started = await autoStart(service, team, r, first, true, chatOrigin(r, [...earlier, message]));
    if (started.kind === "held") {
      if (startBusy(started.error)) return await busy();
      // Its machine offline: the message goes in when it links (src/chat/follow.ts), and the chat says the machine is.
      if (started.error.code === "machine_offline") {
        console.info(`chat: a message of ${r.projectId} waits: ${started.message}`);
        return { kind: "waits", error: started.error };
      }
      // Refused otherwise (a bot moved to fleetd's computers whose repo the App doesn't reach): the chat says why and
      // what to do, once, and the bot's start is tried again, later each time, so the lead starts once the cause is gone.
      const told = started.error.forPerson();
      const why = told.message.startsWith("Waiting for ") ? told.message : `the lead couldn't start: ${told.message.trim().replace(/[.\s]+$/u, "")}${told.fix === undefined ? "" : `. ${told.fix}`}`;
      await notDelivered(service, team, r, message, why, "by itself: fleetd tries again to start the lead", again());
      return { kind: "waits", error: started.error };
    }
    if (started.kind === "started") return await startedWith(service, team, r, message, earlier);
  }
  return await db.transaction(team, async (tx): Promise<Delivered> => {
    // Announcing a quota wait needs the event counter. Take it before the lead, as the queue acknowledgement does.
    await eventsFirst(tx);
    // Shared lock on the lead row: a concurrent move that updates `leads` waits until our `queued_writes` row commits,
    // or we see the moved lead's new thread — a message sent mid-move is never stranded on the old thread or answered twice.
    const stored = await leadGet(tx, r, "share");
    const lead = await leadOf(tx, service, r);
    if (!lead || !(await isHeld(tx, message, true))) return { kind: "none" };
    const thread = stored ? threadOf(stored) : { machineId: r.machineId, threadId: lead.threadId };
    // If the machine running this lead was removed or has been offline >= 2 min with a fallback place ready, keep the
    // message held so `leads.move` delivers it once to the new lead rather than queueing to a dead/removed machine.
    // A lead whose start fleetd's computers refused, moving to an own machine: the
    // message waits held, tried again shortly, never left to a job that may be ending as the move settles: it goes to
    // the replacement once the move lands, or to the waiting session if it is handed back.
    if (stored && thread.machineId === RUNNER_ID && (await heldForMove(tx, service, r, thread.threadId))) {
      await addJob(tx, MESSAGE_JOB, { ...d, messageId }, BUSY_AGAIN_S);
      return { kind: "busy" };
    }
    if (stored && (await awayForMove(tx, clock.now(), r, thread.machineId, thread.threadId))) {
      return { kind: "waits", error: noPlaceOffline() };
    }
    const { wait } = await turnRoute(tx, thread, r, message.person?.personId, clock);
    if (wait) {
      const change = await waitingToSwitch(tx, r, wait);
      await setDelivery(tx, clock, message, "queued", change);
      await recordActivity(tx, clock, r, { kind: "lead", tone: "warning", label: "Message waiting for lead", detail: change, text: change, source: `lead_gone:${message.messageId}` });
      await tryAgain(tx, r, again());
      return { kind: "waits", error: new ToolError("failed", change) };
    }
    return await queueMessage(tx, service, r, stored, lead, message, read.lead ? text : await textFor(tx, r, message, tz, lead.threadId, files), now, again(), refreshFailure);
  });
}

/**
 * Whether `message` is the first a person writes to a bot made to say hello (src/projects/intro.ts) whose lead has said
 * nothing yet: the turn that runs is its hello (the hub's projects/hello.ts, which keeps the turn in memory).
 */
async function beforeHello(tx: Tx, r: ProjectRef, message: ChatMessage): Promise<boolean> {
  const [first] = await tx`select 1 from events where type = 'project.added' and machine_id = ${r.machineId} and project_id = ${r.projectId}
    and (data #>> '{data,hello}' is not null or data #>> '{data,intro}' = 'true')
    and not exists (select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and (data ->> 'author' = 'lead' or (data ->> 'author' = 'human' and seq < ${message.seq}))) limit 1`;
  return first !== undefined;
}

async function queueMessage(tx: Tx, service: Service, r: ProjectRef, stored: StoredLead | undefined, lead: Lead, message: ChatMessage, text: string, now?: boolean, retry?: Retry, refreshFailure?: string): Promise<Delivered> {
  const { clock } = service;
  const thread = stored ? threadOf(stored) : { machineId: r.machineId, threadId: lead.threadId };
  // A new bot's hello gives way to the person's first message, which it would otherwise greet past.
  const stopStep = (now === true && lead.state === "working") || (message.author === "human" && lead.state !== "idle" && (await beforeHello(tx, r, message)));
  // Send Now puts this first without dropping what the turn held: those messages stay open, named to the lead as
  // information after this text, never as an ask of the sender's (./interrupted.ts).
  const held = stopStep ? await interruptedBy(tx, r, thread.threadId, message) : [];
  const who = directPerson(message);
  const pcOwner = who && !held.some((m) => directPerson(m) !== who) ? who : undefined;
  // The lead's state rides along, so it never answers about limits or machines from an older turn.
  const [facts, signIns] = await together(liveFacts(tx, clock, ports(service).sources, r, pcOwner), settledSignIns(tx, r, message, clock.now()));
  // A lead started ahead whose bot got its repos since: the repos as they are now go ahead of its first message.
  const note = stored && (await aheadNote(tx, service, stored));
  if (note === false) {
    // A switch that is due owns the lead's next session, and a sleeping lead's switch waits for a message: this one.
    const change = refreshFailure === undefined ? await waitingToSwitch(tx, r, "Waiting for a lead with the bot's current settings.") : undefined;
    const detail = change ?? refreshFailure!;
    await setHeld(tx, message, true);
    await setDelivery(tx, clock, message, "queued", change);
    await recordActivity(tx, clock, r, { kind: "lead", tone: "warning", label: "Message waiting for lead", detail, text: detail, source: `lead_gone:${message.messageId}` });
    await tryAgain(tx, r, retry ?? { data: { projectRef: r, messageId: message.messageId, retryS: RETRY_FIRST_S }, inS: RETRY_FIRST_S });
    return { kind: "waits", error: new ToolError("failed", detail) };
  }
  await keepInterrupted(tx, message, held.map((m) => m.messageId));
  const said = signIns + text + interruptedNote(held, message) + facts;
  const inputs = inputOf(held, message);
  const notices = lead.state === "working" ? [] : await stranded.pending(tx, r, clock.now(), stranded.chatSource(r, inputs));
  const base = note ? `${note}\n\n${said}` : said;
  const body = [base, ...notices.map((notice) => notice.text)].join("\n");
  // Ask for the next boundary on every ordinary human chat without cancelling work;
  // Send Now interrupts immediately, and background messages stay plain.
  const model = message.author === "human" ? (await ports(service).sources.thread(tx, thread))?.model : undefined;
  const openai = providerOfModel(model ?? "") === "openai";
  const sent = await queueSend({ tx, clock }, thread, body, chatRequestId(message.messageId), undefined, { mode: stopStep ? "now" : message.author === "human" ? "boundary" : "plain" });
  await bindSend(tx, r, thread, chatRequestId(message.messageId), sendNowOrigin(r, held, message));
  await stranded.offered(tx, notices, sendRunId(thread, chatRequestId(message.messageId)), { request: chatRequestId(message.messageId), base });
  // Into a turn its claude runs it joins it; otherwise, a run still starting too, it waits until a turn takes it.
  const underWay = lead.state === "working" && (await tracked(tx, thread))?.activeRunStarting !== true;
  // On OpenAI the link accepting a send is not a turn taking it. Preserve its deterministic
  // run identity even for a disconnected machine, where the queue returns no run id yet.
  const trackedSend = openai || ((thread.machineId === RUNNER_ID || !!model) && !!directPerson(message));
  const delivery = trackedSend || sent.queued ? "queued" : underWay ? (stopStep ? "now" : "steer") : "queued";
  await setDelivery(tx, clock, message, delivery, delivery === "queued" ? message.payerWait : undefined);
  await setHeld(tx, message, false, trackedSend ? sendRunId(thread, chatRequestId(message.messageId)) : undefined);
  if (openai && underWay) await afterChat(tx, clock, r, thread);
  return { kind: "sent" };
}

export async function resumeSwitchedMessages(run: Run, r: ProjectRef) {
  const { tx, service } = run;
  const waiting = (await held(tx, r)).filter(message => message.payerWait);
  for (const message of waiting) await setHeld(tx, message, false);
  await resumeSwitchedWake(run, r, waiting.length ? Date.parse(waiting[0]!.createdAt) : run.clock.now());
  if (!waiting.length) return;
  const stored = await leadGet(tx, r);
  const lead = await leadOf(tx, service, r);
  if (!lead || !stored) throw new Error("Missing switched lead");
  for (const message of waiting) {
    await queueMessage(tx, service, r, stored, lead, { ...message, payerWait: undefined }, await movedTextOf(tx, r, message));
  }
}

/** How long Restart lead waits on the start it makes for a bot's waiting messages before it answers that it is starting: well inside an app's call (30 s). */
export const RESTART_WAIT_MS = 15_000;

/**
 * Restart lead of a bot with no lead whose messages wait for it (`project_set` leadRestart, once its transaction
 * committed): its lead starts now with `newest` and every message before it, as the bot's own try of them would, and
 * what that came to is said; a start still under way after RESTART_WAIT_MS goes on, and is said to. Throws why it
 * didn't start (its repo not reached, its machine offline), in the words its chat line says: the messages stay waiting,
 * tried again by the bot's one try of them (`tryAgain`), never a second.
 */
export async function restartWaiting(service: Service, team: string, r: ProjectRef, newest: ChatMessage): Promise<string> {
  const run = deliverHeld(service, team, { projectRef: r, messageId: newest.messageId });
  const out = await Promise.race([run, Bun.sleep(RESTART_WAIT_MS).then(() => undefined)]);
  if (out === undefined) {
    run.catch((error: unknown) => console.warn(`chat: the restarted lead of ${r.projectId} didn't start: ${error instanceof Error ? error.message : String(error)}`));
    return "Its lead is starting with the messages waiting for it.";
  }
  if (out.kind === "started") return `Its lead started with the ${out.with === 1 ? "message" : `${out.with} messages`} waiting for it.`;
  if (out.kind === "busy") return "A start of its lead is already under way: the messages waiting for it go in once it has started.";
  if (out.kind === "waits") {
    const told = out.error.forPerson();
    const fix = told.fix === undefined ? "" : `${told.fix.trim().replace(/[.\s]+$/u, "")}. `;
    throw new ToolError(told.code, told.message, `${fix}The messages waiting for it stay, and go in once its lead starts.`, told.reason);
  }
  return "The messages waiting for it went in to its lead.";
}

/** Interrupts the lead's turn now, for a Stop an instance of the release before queued. True when it had one. */
async function stopLead(service: Service, team: string, r: ProjectRef): Promise<boolean> {
  const thread = await service.db.transaction(team, async (tx) => {
    const lead = await leadGet(tx, r);
    if (!lead) return undefined;
    const status = (await ports(service).sources.thread(tx, threadOf(lead)))?.status;
    return status === "running" || status === "waiting" ? threadOf(lead) : undefined;
  });
  if (!thread) return false;
  await executors(service).call(team, thread.machineId, "interrupt", { op: "interrupt", sessionId: thread.threadId, reason: "stopped by the person" }, READ_TIMEOUT_MS);
  return true;
}

/**
 * `leads.stop`: the orders open and the agents live (`taskIds`) as the lead's turn was stopped (`chatLeads`). One with no
 * `taskIds`, queued by an instance of the release before, stops the lead's turn first and whatever agents live then.
 */
export const stopJob = outsideJob(async ({ team, clock, service }, job) => {
  const { projectRef: r, by, reason, orderIds, taskIds } = job.data as { projectRef: ProjectRef; by?: string; reason?: string; orderIds?: string[]; taskIds?: string[] };
  try {
    if (!taskIds) await stopLead(service, team, r);
  } catch (error) {
    console.warn(`stop: the lead of ${r.projectId} not interrupted: ${error instanceof Error ? error.message : String(error)}`);
  }
  const why = reason ?? "the human stopped all work";
  const { sources } = ports(service);
  const project = await service.db.transaction(team, async (tx) => {
    const [current] = await tx<{ bot: ProjectRef }[]>`select data -> 'projectRef' as bot from jobs where job_id = ${job.jobId}`;
    const bot = current?.bot ?? r;
    let ids = orderIds;
    if (!ids) {
      const open = (await sources.orders(tx, { projectRef: bot, state: "open", limit: 200 })).map((order) => order.workstreamId);
      const later = await tx<{ id: string }[]>`select opened.data #>> '{data,workstreamId}' as id from events opened
        where opened.project_id = ${bot.projectId} and opened.type = 'workstream.created'
          and opened.data #>> '{data,workstreamId}' = any(${tx.array(open, "text")})
          and not exists (select 1 from events stopped where stopped.project_id = opened.project_id
            and stopped.machine_id in (opened.machine_id, ${bot.machineId}) and stopped.seq > opened.seq
            and stopped.type = 'chat.activity' and stopped.data #>> '{data,kind}' = 'stop')`;
      ids = open.filter((id) => !later.some((row) => row.id === id));
    }
    for (const id of ids) {
      await stopOrder(tx, clock, id, why, `Stopped: ${why}.`, by);
    }
    return bot;
  });
  await cancelLive(service, team, project, "Cancelled: the human stopped all work.", taskIds);
});

/**
 * Cancels the project's live agents (`taskIds`: of these), each in turn: one its machine can't stop, or one that ended meanwhile, is passed
 * over and the others still go. Waits on their machines, so the caller holds no transaction.
 */
export async function cancelLive(service: Service, team: string, r: ProjectRef, reason: string, taskIds?: readonly string[]): Promise<void> {
  const { work } = ports(service);
  for (const taskId of taskIds ?? (await service.db.transaction(team, (tx) => work.live(tx, r)))) {
    await work.cancel(service, team, r, taskId, reason).catch((error: unknown) => {
      console.warn(`stop: agent ${taskId} not stopped: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}

/**
 * `leads.cancel_work`: what a removed project's follower queued (its live agents), or a removed repo (the agents
 * named), out of the queuing transaction.
 */
export const cancelJob = outsideJob(async ({ team, service }, job) => {
  const { projectRef: r, reason, taskIds } = job.data as { projectRef: ProjectRef; reason: string; taskIds?: string[] };
  await cancelLive(service, team, r, reason, taskIds);
});

/**
 * Chat's `leads` seam: its jobs are this area's. A stop ends what waits for the lead with no machine to ask (a
 * recovery, drafts, a turn parked at a limit, a start tried again), then has the lead's machine end its turn, which
 * counts as stopped only once that machine said so (./stop.ts); the orders and agents are those the job stops.
 */
export const chatLeads = (service: Service): Leads => ({
  ...LEADS_PENDING,
  working: (tx, r) => leadWorking(tx, r),
  workingMany: (tx, refs) => leadsWorking(tx, refs),
  signedIn: (tx, r) => signInTold(service, tx, r),
  commandRan: (tx, r, taskId, text) => commandRan(service, tx, r, taskId, text),
  stop: async (_service, team, r, by, reason, said) => {
    const found = await service.db.transaction(team, (tx) => stopWaiting(service, tx, r, by));
    const ended = found.press !== undefined && found.working && found.linked && await interruptLead(service, team, found.press.thread);
    return await service.db.transaction(team, async (tx) => {
      await eventsFirst(tx);
      const { press, working } = found;
      let lead = !working ? found.cancelled : ended || (press && await endedStopped(tx, press)) ? true : undefined;
      // Read before anything is asked again: what that turn starts isn't this Stop's.
      const p = ports(service);
      const orders = await p.sources.orders(tx, { projectRef: r, state: "open", limit: 200 });
      const live = await p.work.live(tx, r);
      if (press && (working ? lead : found.turn)) await finishStop({ tx, team, clock: service.clock, service }, r, press);
      else if (press && !working && await endAsked({ tx, team, clock: service.clock, service }, r, press, true)) lead = true;
      const stopped: Stopped = { lead, orders: orders.length, cancelled: live.length, left: 0, offTrain: [], only: await onlyOf(tx, by) };
      await settleStop(tx, r, press, stopped, said);
      await addJob(tx, STOP_JOB, { projectRef: r, by: by.keyId, reason, orderIds: orders.map((order) => order.workstreamId), taskIds: live });
      return stopped;
    });
  },
});

/**
 * What of the lead's a stop ends without its machine, and what is left to ask it. `turn`: a turn was among it (a
 * recovery, a parked one, a start), whose messages a stop's end sees to (./stop.ts `finishStop`).
 */
async function stopWaiting(service: Service, tx: Tx, r: ProjectRef, by: Presser): Promise<{ press?: Press; working: boolean; linked: boolean; cancelled: boolean; turn: boolean }> {
  // After a wake being written, so this ends it too, and before the counter, as the wake takes them.
  await lockWakes(tx, r);
  await eventsFirst(tx);
  let turn = await finishRecovery(tx, r);
  let cancelled = turn;
  if (legacyDrafts(service).enabled && await draftReaders(tx, service)) await adoptDrafts(tx, service, r, "retire");
  else if (await stopLegacyWrites(tx, service, r)) cancelled = true;
  const drafts = await tx<{ id: string; draft_owner: string | null }[]>`select 'W' || n as id, draft_owner from workstreams where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and not draft_retired and state = 'open' and not (data ? 'brief') and (draft_event is not null or
      (${legacyDrafts(service).enabled} and exists (select 1 from jobs j where kind = 'leads.fresh' and j.data -> 'projectRef' = ${r}::jsonb
        and j.data -> 'triggers' @> jsonb_build_array(jsonb_build_object('kind', 'intent', 'workstreamId', 'W' || workstreams.n))))) for update`;
  const batched = drafts.length ? await batchedDrafts(tx, r) : undefined;
  for (const { id, draft_owner } of drafts) {
    const batch = batched?.get(id) ?? (draft_owner?.startsWith("factory:") ? draft_owner.slice(8) : undefined);
    const removed = await tx<{ write_id: string }[]>`delete from queued_writes where draft_id = ${id} and sent_ms is null
      and machine_id not like 'launch:%' returning write_id`;
    const parked = !removed.length && (await tx`select 1 from queued_writes where draft_id = ${id} and machine_id like 'launch:%'`).length;
    await finishDraft(tx, id, parked || !batch ? "stopped" : removed.some((row) => row.write_id === batch) ? "stopped_batch" : "uncertain");
    cancelled = true;
  }
  if (drafts.length) {
    const ids = tx.array(drafts.map(({ id }) => id), "text");
    await tx`update jobs set data = jsonb_set(data, '{triggers}', (select coalesce(jsonb_agg(item order by ord), '[]'::jsonb)
        from jsonb_array_elements(data -> 'triggers') with ordinality as batch(item, ord)
        where (item ->> 'kind' = 'intent' and item ->> 'workstreamId' = any(${ids})) is not true)),
      claim = case when started_at is null then null else claim end,
      leased_until = case when started_at is null then null else leased_until end
      where kind = 'leads.fresh' and data -> 'projectRef' = ${r}::jsonb
        and exists (select 1 from jsonb_array_elements(data -> 'triggers') item
          where item ->> 'kind' = 'intent' and item ->> 'workstreamId' = any(${ids}))`;
  }
  const running = await leadGet(tx, r, "update");
  if (!running) return { working: false, linked: false, cancelled, turn: false };
  const own = ownOf(await onlyOf(tx, by));
  const thread = threadOf(running);
  const parked = await stopParkedLead(tx, service.clock, r.projectId, thread, await withdrawUsage(tx, thread));
  if (parked) {
    cancelled = turn = true;
    if (parked.limitSeq) await holdStartMessages(tx, service.clock, r, parked.thread, parked.limitSeq, undefined, parked.turnRunIds, own);
    await tx`update leads set switch_resume = false, switch_candidate = null, switch_candidate_ms = null,
      switch_id = case when switch_id is not null then gen_random_uuid() end
      where machine_id = ${r.machineId} and project_id = ${r.projectId} and switch_resume`;
  }
  const pending = !parked && await pendingStart(tx, running);
  if (pending) {
    await holdStartMessages(tx, service.clock, r, thread, pending.seq, undefined, [], own);
    cancelled = turn = true;
  }
  return { press: await pressed(tx, r, thread, by), working: !parked && (await leadWorking(tx, r) || (!pending && await handedOver(tx, thread))), linked: await ports(service).machines.linked(tx, thread.machineId), cancelled, turn };
}

/** How many of a chat's waiting messages one run's start shows delivered at most: the newest. */
const TOOK_MAX = 50;

/**
 * A session's run began for real (the executor's `runStarted`): when it is a project's lead's, the messages for it
 * that waited, except separately bound OpenAI sends, went in with it and show delivered (`turn`).
 */
async function turnTook(tx: Tx, clock: Clock, machineId: string, threadId: string, runId: string): Promise<void> {
  const lead = await leadOfThread(tx, { machineId, threadId });
  if (!lead) return;
  // A stale start cannot acknowledge the next generation's frozen queue.
  if ((await tx`select 1 from leads where machine_id = ${lead.projectRef.machineId} and project_id = ${lead.projectRef.projectId} and (switch_due in (1, 3) or thread_id <> ${threadId})`).length) return;
  const rows = await tx<{ data: ChatMessage; delivery_run_id: string | null }[]>`select data, delivery_run_id from chat_messages
    where machine_id = ${lead.projectRef.machineId} and project_id = ${lead.projectRef.projectId} and held = 0 and created_ms <= ${clock.now()}
      and data ->> 'delivery' = 'queued' and data ->> 'author' in ('human', 'agent')
      and (delivery_run_id is null or (delivery_run_id = ${runId} and data ? 'payerWait'))
    order by seq desc limit ${TOOK_MAX}`;
  for (const row of rows.reverse()) await setDelivery(tx, clock, row.data, row.delivery_run_id ? "queued" : "turn");
}

/** Chat goes through this area for its lead from the instance's start; a message the node refused comes back here. */
export function chatSeam(service: Service): void {
  onChat(service).claimRetry = async (tx, thread, seq, run) => {
    await eventsFirst(tx);
    const lead = await leadOfThread(tx, thread);
    if (!lead || !(await retryCurrent(tx, lead, seq))) return false;
    await holdStartMessages(tx, service.clock, lead.projectRef, thread, seq, run);
    return true;
  };
  onChat(service).settleRetry = settleStartRetry;
  onChat(service).redeliver = async (tx, thread, run, messageId, runs) =>
    !!(await redelivery(tx, messageId, service.clock.now(), { thread, run, runs })).eligible;
  onChat(service).schedule = async (tx, thread, run, opts, capabilities, request) => {
    if (request.startsWith("fleetd-wake:") && await waitingForReply(tx, request)) return;
    return scheduleSend(tx, thread, run, opts, capabilities, service.clock, request);
  };
  onChat(service).accepted = linkedAccepted;
  chatPorts(service).leads = chatLeads(service);
  // A lead's waiting messages show taken; a task's card is read again, now at work (../tasks/tasks.ts `runBegan`).
  executors(service).sinks.runStarted = async (tx, machineId, threadId, runId) => {
    await turnTook(tx, service.clock, machineId, threadId, runId);
    await runBegan(tx, service.clock, machineId, threadId);
  };
  // A lead's computer that went to sleep or woke, or a lead that went to work or stopped: its chat state says so (the
  // sidebar's and the chat's bot, and the bot waking in the reply's place from its start's first step).
  // A lead that stopped working is said idle by a mirror (./mirror.ts), once its turn's reply is in the chat: said here
  // first, the apps' bot left the reply's place before the reply arrived. At the latest IDLE_DUE_S on, it is
  // said whatever the mirror came to.
  executors(service).sinks.asleep = async (tx, machineId, threadId) => {
    const lead = await leadOfThread(tx, { machineId, threadId });
    if (!lead) return;
    const r = lead.projectRef;
    if (!(await leadWorking(tx, r)) && (await saidWorking(tx, r))) {
      await addJob(tx, MIRROR_JOB, { projectRef: r });
      await addJob(tx, IDLE_DUE_JOB, { projectRef: r }, IDLE_DUE_S);
      return;
    }
    await told(tx, service.clock, chatPorts(service), r);
  };
  onChat(service).undelivered = async (tx, run, request) => {
    await stranded.undelivered(tx, run, request);
    if (!request.startsWith("fleetd-wake:")) return;
    await restorePayerWake(tx, request);
    await tx`update train_main_red set notice = null, notified_request = null where notified_request = ${request}`;
    await tx`update train_fix_orders set wake_request = '' where wake_request = ${request}`;
  };
  onChat(service).requeue = (tx, run, request) => stranded.transfer(tx, run, `queue:${request}`);
  onChat(service).prepare = async (tx, now, run, request, base, mainRedOnly) => {
    const message = await stranded.queued(tx, now, run, request, base);
    return mainRedOnly === null ? message : queuedRed(tx, run, request, message, mainRedOnly);
  };
  onChat(service).refused = async (tx, clock, messageId, thread, error) => {
    const message = await byId(tx, messageId);
    if (!message) return;
    // Waiting again, never shown delivered, until this job puts it in a fresh lead's session or says why it can't. It
    // carries no zone: the job stamps it in the chat's.
    await setDelivery(tx, clock, message, "queued");
    await setHeld(tx, message, true);
    const refused: Refused = { threadId: thread.threadId, unknown: error.kind === "ThreadNotFound", why: error.message };
    await addJob(tx, MESSAGE_JOB, { projectRef: message.projectRef, messageId, refused });
  };
}

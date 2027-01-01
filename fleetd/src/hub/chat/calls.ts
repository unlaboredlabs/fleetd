// The chat's lead calls: the lead's `nudge`, and its `reply`: an answer to a waiting person posted mid-turn. Reading back
// through the chat (`chat_search`, `chat_read`) is project_lead/recall.ts.
import type { ChatMessage, ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { leadCalls, type LeadCaller } from "../leads/seams.ts";
import { leadThread, settleConnects } from "./flow.ts";
import { unanswered } from "../leads/recap.ts";
import { turnMessages } from "../leads/inputs.ts";
import { parseMs } from "../store/time.ts";
import { addressedIds, answerMarker, waitHint } from "./answers.ts";
import { leadSource, leadText, replyHash, replySource, replyWords } from "./history.ts";
import { chat } from "./index.ts";
import { parts as partsOf, unshown } from "./parts.ts";

export function registerLeadCalls(hub: Hub): void {
  const calls = leadCalls(hub);
  calls.register("nudge", (caller, call) => nudge(hub, caller, call));
  calls.register("reply", (caller, call) => reply(hub, caller, call));
}

/**
 * The lead's `nudge`: flags the message its turn ends with, which posts as the turn ends (history's `leadMessages`):
 * nothing of a turn is in the chat while it runs. A turn that ends with QUIET flags nothing (flow's `mirror`).
 */
export function nudge(hub: Hub, caller: LeadCaller, call: Record<string, unknown>) {
  if (caller.agent.kind !== "lead") throw new ToolError("forbidden", "Only a bot's lead nudges, and only its own messages.");
  const reason = typeof call.reason === "string" ? call.reason : "";
  if ([...reason].length < 1 || [...reason].length > 200 || /[\r\n]/.test(reason)) {
    throw new ToolError("invalid", "reason: give what to look at in a few words, on one line, at most 200 characters.");
  }
  const thread = leadThread(hub, caller.projectRef);
  if (!thread) throw new ToolError("invalid", "Your bot has no lead session to flag a message of.");
  chat(hub).nudgeOnLanding(leadSource(thread.threadId, ""), reason);
  return { next: "Flagged: the message you end this turn with shows as something to look at once it is in the chat. Write it last, after every tool call." };
}

/** The longest `reply`, in characters. */
export const REPLY_MAX = 8000;
/** The chat rows read back for the person's messages still waiting, as the restart recap reads them. */
const REPLY_ROWS = 200;

const notWaiting = (message: string) => new ToolError("invalid", message, "If this is refused, answer in your final text.", "not_waiting");

/** The project's newest chat, and the person's messages of the running turn (`messageIds`) no lead message answers, oldest first. */
function waitingIn(hub: Hub, r: ProjectRef, messageIds: string[]): { recent: ChatMessage[]; waiting: ChatMessage[] } {
  const recent = hub.db
    .all<{ data: string }>("SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND held = 0 ORDER BY seq DESC LIMIT ?3", [
      r.machineId,
      r.projectId,
      REPLY_ROWS,
    ])
    .map((row) => JSON.parse(row.data) as ChatMessage);
  const open = unanswered(recent);
  // The turn's messages, and those a Send Now among them pushed aside: the lead read those in an earlier turn.
  const held = new Set(messageIds);
  for (const m of recent) if (messageIds.includes(m.messageId)) for (const id of m.interrupted ?? []) held.add(id);
  // Oldest first, as the person wrote them.
  const waiting = recent.filter((m) => open.has(m.messageId) && held.has(m.messageId)).reverse();
  return { recent, waiting };
}

/** The messages a tool result already said wait. */
const hinted = (hub: Hub) => hub.area<Set<string>>("chat_wait_hints", () => new Set());

/** What a tool result of the lead's adds while the person waits for a first word in its running turn (`waitHint`). */
export function personWaiting(hub: Hub, { projectRef: r, threadId, via }: LeadCaller): string | undefined {
  const thread = leadThread(hub, r);
  if (!thread || threadId !== thread.threadId || (via !== undefined && via !== thread.machineId)) return undefined;
  const turn = turnMessages(hub, r, thread);
  if (!turn?.messageIds.length) return undefined;
  const { waiting } = waitingIn(hub, r, turn.messageIds);
  return waitHint(hinted(hub), `${r.machineId}/${r.projectId}`, waiting.map((m) => ({ id: m.messageId, sinceMs: parseMs(m.createdAt) ?? Infinity })), hub.clock.now());
}

/**
 * The lead's `reply`: its answer to the person, posted now while its turn goes on, as a final text would be (leadText;
 * opening `[m12]`s become the bubble's quote). Only the bot's current lead session calls it, mid-turn, and it answers only
 * the person's messages that entered this turn (inputs.ts) and that no lead message answers yet (recap's `unanswered`):
 * never one still on its way to the model, and never a progress note. Unmarked words answer the one waiting message;
 * with more waiting it names them. The messages it answers are always recorded (`addressed`), so a newer one stays waiting.
 */
export function reply(hub: Hub, caller: LeadCaller, call: Record<string, unknown>) {
  const r = caller.projectRef;
  const thread = leadThread(hub, r);
  if (caller.agent.kind !== "lead" || !thread || caller.threadId !== thread.threadId || (caller.via !== undefined && caller.via !== thread.machineId)) {
    throw new ToolError("forbidden", "Only the bot's lead, in its current session, replies in its chat.", "Put your answer in your final text.", "not_lead");
  }
  const raw = typeof call.text === "string" ? call.text : "";
  if ([...raw].length > REPLY_MAX) throw new ToolError("invalid", `text: at most ${REPLY_MAX} characters.`);
  const text = leadText(raw);
  if (replyWords(text) === "") throw new ToolError("invalid", "text: give your answer in words; (quiet) posts nothing.", "Answer the person in your final text.");
  const turn = turnMessages(hub, r, thread);
  if (!turn) throw notWaiting("No turn of yours is running with a person's message in it.");
  const c = chat(hub);
  // Every bubble's opening ids, as the chat records them (addressedIds), so a later paragraph never names one unchecked.
  const marked = (words: string) => addressedIds({ text: words, parts: partsOf(words) } as ChatMessage);
  const named = answerMarker(text) && marked(text);
  // The same call again (its resend is answered by callId first) is the bubble it posted.
  const posted = named && c.bySource(r, replySource(thread.threadId, turn.turn, text, named));
  if (posted) return { messageId: posted.messageId, next: REPLY_NEXT };
  const { recent, waiting } = waitingIn(hub, r, turn.messageIds);
  // Unmarked words this turn already posted: with nothing left waiting, the same call again gets that bubble; with a
  // newer message waiting, which one they answer is the lead's to say, so they never post for it unasked nor read as posted.
  const row = named
    ? undefined
    : hub.db.all<{ data: string }>(
        `SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND substr(source, 1, length(?3)) = ?3
         AND substr(source, -length(?4)) = ?4 ORDER BY seq DESC LIMIT 1`,
        [r.machineId, r.projectId, `${leadSource(thread.threadId, "reply:")}${turn.turn}:`, `:${replyHash(text)}`],
      )[0];
  const same = row ? (JSON.parse(row.data) as ChatMessage) : undefined;
  if (waiting.length === 0) {
    if (same) return { messageId: same.messageId, next: REPLY_NEXT };
    throw notWaiting("No message of the person's in this turn is still waiting on you: a reply already answers each.");
  }
  if (same) {
    const was = (same.addressed ?? []).map((id) => `[${id}]`).join(" ");
    throw new ToolError("invalid", `These words were already posted this turn for ${was}. Waiting: ${waiting.map((m) => `[${m.messageId}]`).join(" ")}.`, "Open with the [mN] of each waiting message they answer too.");
  }
  const list = waiting.map((m) => `[${m.messageId}]`).join(" ");
  // Unmarked words answer one waiting message; with more, the lead names which, so a reply for A never answers B.
  if (!named && waiting.length > 1) throw new ToolError("invalid", `${waiting.length} of the person's messages wait on you: ${list}.`, "Open with the [mN] of each one this answers.");
  const words = named ? text : `[${waiting[0]!.messageId}] ${text}`;
  const ids = marked(words) ?? [waiting[0]!.messageId];
  const stray = ids.filter((id) => !waiting.some((m) => m.messageId === id));
  if (stray.length > 0) {
    throw notWaiting(`${stray.map((id) => `[${id}]`).join(" ")}: not a message of the person's in this turn that still waits on you. Waiting: ${list}.`);
  }
  // Keyed on the messages it answers, so the same words for a newer message are a reply of their own.
  const { message } = c.add(r, { author: "lead", text: words, source: replySource(thread.threadId, turn.turn, text, ids), addressed: ids });
  if (message.parts?.some((p) => p.block?.kind === "ask" && p.block.connect !== undefined)) settleConnects(hub, r);
  // A block that didn't show is this turn's to fix, before the person looks.
  const told = unshown(words);
  return { messageId: message.messageId, next: told?.failed ? `Posted in the chat, but${told.line.slice(1)}, in your final text.` : REPLY_NEXT };
}

const REPLY_NEXT =
  "Posted in the chat. Carry on with your work. Your final text adds only what is new since, or is (quiet): never repeat this reply.";

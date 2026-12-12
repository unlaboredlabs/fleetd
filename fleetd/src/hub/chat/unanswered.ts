// A person's message whose lead turn ended with nothing for them: no text, or only `(quiet)` (W788). On the cloud a
// lead answering "retry" removed a repo, saved a memory and ended with no reply, and the person had to ask "so ??"
// (2026-11-22). A prompt line already said `(quiet)` never answers a person, so the hub checks it: as a completed turn
// ends, a person's message written since the lead's thread last ended that no lead message answers wakes the lead once
// to answer it; if that turn posts nothing either, a plain line says so in the chat. Never more: one ask per message.
// A turn the person's message didn't come into (a wake: an agent's result, an event, an automation) keeps `(quiet)`
// as silence, since the person's last message is then older than the thread's last end, or answered.
import type { ChatMessage, HubEvent, ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { leads } from "../leads/index.ts";
import { leadWiring } from "../leads/ports.ts";
import { threadOf } from "../leads/stored.ts";
import { oneLine } from "../leads/text.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { parseMs } from "../store/time.ts";
import { chat } from "./index.ts";

/** The chat's line when the lead, asked once, still didn't answer. */
export const NO_REPLY_LINE = "The lead ended its turn without replying to your message. Write again if you still need an answer.";

/** The wake's line: which message has no answer, by its id, and that `(quiet)` isn't one. */
export const askLine = (m: Pick<ChatMessage, "messageId" | "text">) =>
  `- The person's message [${m.messageId}] "${oneLine(m.text, 200) || "(files only)"}" has no reply: your turn ended without words for it (it ended with \`(quiet)\`, which posts nothing, no text, a reply that named only their other messages, or one that named none while several of theirs waited). \`(quiet)\` never answers a person's own message: answer it now, in a line or two, with what you did or found, opening the answer with [${m.messageId}]. If a reply above already answered it, open a line with [${m.messageId}] and say so in a few words instead of repeating it.`;

/**
 * The messages each project's lead was asked to answer, by project: each id, and whether its ask is `deferred`. A
 * deferred one wasn't asked yet: its queued ask was dropped because a turn was already running when it flushed, or the
 * turn it came into ended while the lead's next turn already ran. If that next turn also leaves it open, it's asked
 * once (even though it predates the earlier turn's end). In memory: a restart between the ask and its turn's end
 * leaves that turn as it ends, and asks nothing again, since the message is then older than the thread's last end.
 */
type Asked = Map<string, boolean>;
const asked = (hub: Hub) => hub.area("chat_unanswered", () => new Map<string, Asked>());

/** Whether the project's lead thread is currently mid-turn, as the store last saw it. */
function threadWorking(hub: Hub, r: ProjectRef): boolean {
  const lead = leads(hub).records.leadGet(r);
  if (!lead) return false;
  const status = store(hub).threadGet(threadOf(lead))?.thread.status;
  return status === "running" || status === "waiting";
}

/** A message of the person's for the lead: not one only to others they mentioned. */
const forLead = (m: ChatMessage) => !(m.mentionFrom === undefined && (m.mentions?.length ?? 0) > 0);

/** The person's messages for the lead that no lead answer covers (chat `open`), oldest first. */
const openFor = (hub: Hub, r: ProjectRef) => chat(hub).open(r).filter(forLead);

const isAsk = (t: { kind: string; line?: string }) => t.kind === "line" && t.line === "unanswered";

/**
 * Re-checks a queued `unanswered` wake at delivery: true only when a message it asks for still has no lead answer
 * covering it (chat `open`) and the lead isn't already mid-turn (which will either answer it or end and check again).
 * When dropped for a running turn, marks its messages deferred so if that turn also leaves them open they're asked once.
 */
export function stillUnanswered(hub: Hub, r: ProjectRef, working = threadWorking(hub, r)): boolean {
  const k = `${r.machineId}/${r.projectId}`;
  const entry = asked(hub).get(k);
  if (entry === undefined) return false;
  const open = new Set(openFor(hub, r).map((m) => m.messageId));
  for (const id of [...entry.keys()]) if (!open.has(id)) entry.delete(id);
  if (entry.size === 0) asked(hub).delete(k);
  const due = [...entry].filter(([, deferred]) => !deferred).map(([id]) => id);
  if (due.length === 0) return false;
  if (working) {
    for (const id of due) entry.set(id, true);
    return false;
  }
  return true;
}

/** The lead thread's last end (a completed or stopped turn) before `seq`, in ms. */
function endedBefore(hub: Hub, r: ProjectRef, thread: ThreadRef, seq: number): number | undefined {
  const nodeProjectId = store(hub).checkoutGet(r, thread.machineId, "")?.nodeProjectId ?? r.projectId;
  const page = events(hub).projectPage({ machineId: thread.machineId, projectId: nodeProjectId }, seq, ["thread.completed", "thread.interrupted"], false, 200);
  const last = page.events.find((e: HubEvent) => (e.threadId ?? (e.data as { threadId?: unknown } | undefined)?.threadId) === thread.threadId);
  return last ? parseMs(last.at) : undefined;
}

/**
 * The open messages a turn ended by event `seq` owes an ask, of `open`: one not asked yet that came after the thread's
 * end before it (one older came into an earlier turn, which already checked it), or one whose ask was deferred.
 */
function owed(hub: Hub, r: ProjectRef, thread: ThreadRef, seq: number, open: ChatMessage[], prev: Asked | undefined): ChatMessage[] {
  let before: number | undefined | null = null;
  return open.filter((m) => {
    const deferred = prev?.get(m.messageId);
    if (deferred !== undefined) return deferred;
    if (before === null) before = endedBefore(hub, r, thread, seq);
    return before === undefined || (parseMs(m.createdAt) ?? 0) > before;
  });
}

/**
 * At a completed turn of the project's lead (`thread`, ended by event `seq`), its replies landed: each of the person's
 * messages the turn left with no answer covering it is asked for once, all in one wake, then reported as a
 * status/Activity event ending the wait. Returns true when it ended the wait (caller updates chat state).
 */
export function unanswered(hub: Hub, r: ProjectRef, thread: ThreadRef, seq: number): boolean {
  leadWiring(hub).hooks.unansweredOk ??= (p) => stillUnanswered(hub, p);
  const k = `${r.machineId}/${r.projectId}`;
  const open = openFor(hub, r);
  const prev = asked(hub).get(k);
  const again = open.filter((m) => prev?.get(m.messageId) === false);
  const fresh = owed(hub, r, thread, seq, open, prev);
  // An ask still debouncing hasn't reached the lead yet: let it flush before giving up on its messages.
  const pending = again.length > 0 && leads(hub).wakes.pending(r, isAsk);
  const last = again.at(-1);
  if (last && !pending) {
    chat(hub).activity(r, { kind: "lead", tone: "warning", label: NO_REPLY_LINE, endsWait: true, source: `unanswered:${last.messageId}` });
  }
  // A queued ask stands in for the one before it, so one still pending is asked again with the new ones.
  const ask = pending ? [...again, ...fresh] : fresh;
  if (ask.length === 0) asked(hub).delete(k);
  else asked(hub).set(k, new Map(ask.map((m) => [m.messageId, false])));
  if (fresh.length > 0) leads(hub).wakes.trigger(r, { kind: "line", line: "unanswered", text: ask.map(askLine).join("\n") });
  return last !== undefined && !pending;
}

/**
 * At a completed turn read while the lead's next turn already runs (a wake or a queued input started it), which may
 * still answer what it left: the messages it would ask for wait, deferred, for the end of that turn, which asks them
 * once if they're still open, though they came before this turn's end.
 */
export function unansweredLater(hub: Hub, r: ProjectRef, thread: ThreadRef, seq: number): void {
  const k = `${r.machineId}/${r.projectId}`;
  const prev = asked(hub).get(k);
  const fresh = owed(hub, r, thread, seq, openFor(hub, r), prev);
  if (fresh.length === 0) return;
  const next = prev ?? new Map<string, boolean>();
  for (const m of fresh) next.set(m.messageId, true);
  asked(hub).set(k, next);
}

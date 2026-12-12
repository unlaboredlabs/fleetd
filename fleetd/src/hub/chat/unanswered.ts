// A person's message whose lead turn ended with nothing for them: no text, or only `(quiet)` (W788). On the cloud a
// lead answering "retry" removed a repo, saved a memory and ended with no reply, and the person had to ask "so ??"
// (2026-11-22). A prompt line already said `(quiet)` never answers a person, so the hub checks it: as a completed turn
// ends, a person's message written since the lead's thread last ended that no lead message answers wakes the lead once
// to answer it; if that turn posts nothing either, a plain line says so in the chat. Never more: one ask per message.
// A turn the person's message didn't come into (a wake: an agent's result, an event, an automation) keeps `(quiet)`
// as silence, since the person's last message is then older than the thread's last end, or answered.
import type { HubEvent, ProjectRef, ThreadRef } from "../../shared/contracts.ts";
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

/** The wake's line: which message has no answer, and that `(quiet)` isn't one. */
export const askLine = (text: string) =>
  `- The person's message "${oneLine(text, 200) || "(files only)"}" has no reply: your turn ended without words for it (it ended with \`(quiet)\`, which posts nothing, no text, or a reply that opened only with the ids of their earlier messages). \`(quiet)\` never answers a person's own message: answer it now, in a line or two, with what you did or found.`;

/**
 * The message each project's lead was asked to answer, by project. `deferred`: a queued ask was dropped because a
 * turn was already running when it flushed, so if that turn also ends quiet it still asks once (even though the
 * message predates the earlier turn's end). In memory: a restart between the ask and its turn's end leaves that turn
 * as it ends, and asks nothing again, since the message is then older than the thread's last end.
 */
type Asked = { messageId: string; deferred?: boolean };
const asked = (hub: Hub) => hub.area("chat_unanswered", () => new Map<string, Asked>());

/** Whether the project's lead thread is currently mid-turn, as the store last saw it. */
function threadWorking(hub: Hub, r: ProjectRef): boolean {
  const lead = leads(hub).records.leadGet(r);
  if (!lead) return false;
  const status = store(hub).threadGet(threadOf(lead))?.thread.status;
  return status === "running" || status === "waiting";
}

/**
 * Re-checks a queued `unanswered` wake at delivery: true only when the asked message is still the person's latest,
 * not held, has no lead reply after it that answers it (one that names only earlier messages doesn't), and the lead isn't already mid-turn (which will either answer it or end and
 * check again). When dropped for a running turn, marks it deferred so if that turn also ends quiet it still asks once.
 */
export function stillUnanswered(hub: Hub, r: ProjectRef, working = threadWorking(hub, r)): boolean {
  const k = `${r.machineId}/${r.projectId}`;
  const entry = asked(hub).get(k);
  if (entry === undefined || entry.deferred) return false;
  const c = chat(hub);
  const m = c.lastHuman(r);
  if (!m || m.messageId !== entry.messageId || c.isHeld(m) || c.answered(r, m) || (m.mentionFrom === undefined && (m.mentions?.length ?? 0) > 0)) {
    asked(hub).delete(k);
    return false;
  }
  if (working) {
    asked(hub).set(k, { messageId: entry.messageId, deferred: true });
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
 * At a completed turn of the project's lead (`thread`, ended by event `seq`), its replies landed: the person's last
 * message, when the turn left it with no reply, is asked for once, then reported as a status/Activity event ending the
 * wait. Returns true when it ended the wait (caller updates chat state).
 */
export function unanswered(hub: Hub, r: ProjectRef, thread: ThreadRef, seq: number): boolean {
  leadWiring(hub).hooks.unansweredOk ??= (p) => stillUnanswered(hub, p);
  const c = chat(hub);
  const k = `${r.machineId}/${r.projectId}`;
  const m = c.lastHuman(r);
  if (!m || c.isHeld(m) || c.answered(r, m) || (m.mentionFrom === undefined && (m.mentions?.length ?? 0) > 0)) {
    asked(hub).delete(k);
    return false;
  }
  const prev = asked(hub).get(k);
  if (prev?.messageId === m.messageId && !prev.deferred) {
    // The ask is still debouncing and hasn't reached the lead yet: let it flush before giving up.
    if (leads(hub).wakes.pending(r, (t) => t.kind === "line" && t.line === "unanswered")) return false;
    asked(hub).delete(k);
    c.activity(r, { kind: "lead", tone: "warning", label: NO_REPLY_LINE, endsWait: true, source: `unanswered:${m.messageId}` });
    return true;
  }
  if (!(prev?.messageId === m.messageId && prev.deferred)) {
    const before = endedBefore(hub, r, thread, seq);
    if (before !== undefined && (parseMs(m.createdAt) ?? 0) <= before) return false;
  }
  asked(hub).set(k, { messageId: m.messageId });
  leads(hub).wakes.trigger(r, { kind: "line", line: "unanswered", text: askLine(m.text) });
  return false;
}

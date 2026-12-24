// A person's message whose lead turn ended with nothing for them: no text, or only `(quiet)` (W788). On the cloud a
// lead answering "retry" removed a repo, saved a memory and ended with no reply, and the person had to ask "so ??"
// (2026-11-22). A prompt line already said `(quiet)` never answers a person, so the hub checks it: as a completed turn
// ends, a person's message no turn's end has checked yet (its facts, asks.ts) that no lead message answers wakes the
// lead once to answer it; if that turn posts nothing either, a plain line says so in the chat. Never more: one ask per
// message. A turn the person's message didn't come into (a wake: an agent's result, an event, an automation) keeps
// `(quiet)` as silence, since an earlier end already checked the person's message, or it is answered.
import type { ChatMessage, HubEvent, ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { leads, RECENT_CHAT_ROWS } from "../leads/index.ts";
import { turnMessages } from "../leads/inputs.ts";
import { unanswered as waitingIds } from "../leads/recap.ts";
import { byAsker } from "../leads/payer.ts";
import { leadWiring } from "../leads/ports.ts";
import { threadOf } from "../leads/stored.ts";
import { oneLine } from "../leads/text.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { writer } from "../people/store.ts";
import { parseMs } from "../store/time.ts";
import { answerQuote } from "./answers.ts";
import { type Fact, factsKept, factsOf, isAsk, reconcileAsks, setFact } from "./asks.ts";
import { chat } from "./index.ts";
import { writeQueue } from "../queue/index.ts";

/** The chat's line when the lead, asked once, still didn't answer. */
export const NO_REPLY_LINE = "The lead ended its turn without replying to your message. Write again if you still need an answer.";

/** The wake's line: which message has no answer, by its id, and that `(quiet)` isn't one. */
export const askLine = (m: Pick<ChatMessage, "messageId" | "text">) =>
  `- The person's message [${m.messageId}] "${oneLine(m.text, 200) || "(files only)"}" has no reply: your turn ended without words for it (someone else's Stop cut it short, it ended with \`(quiet)\`, which posts nothing, no text, a reply that named only their other messages, or one that named none while several of theirs waited). \`(quiet)\` never answers a person's own message: answer it now, in a line or two, with what you did or found, opening the answer with [${m.messageId}]. If a reply above already answered it, open a line with [${m.messageId}] and say so in a few words instead of repeating it. If a Stop cut your work on it short, do that work now, and leave what the person who pressed Stop had asked for.`;

/** Whether the project's lead thread is currently mid-turn, as the store last saw it. */
function threadWorking(hub: Hub, r: ProjectRef): boolean {
  const lead = leads(hub).records.leadGet(r);
  if (!lead) return false;
  const status = store(hub).threadGet(threadOf(lead))?.thread.status;
  return status === "running" || status === "waiting";
}

/** A message of the person's for the lead: not one only to others they mentioned. */
const forLead = (m: ChatMessage) => !(m.mentionFrom === undefined && (m.mentions?.length ?? 0) > 0);

/**
 * The person's messages for the lead that no lead answer covers (chat `open`), oldest first. One a Send Now pushed aside
 * isn't asked for: the lead was told of it with the Send Now, and the chat says so once if no reply names it
 * (`interruptedLeft`).
 */
export const openFor = (hub: Hub, r: ProjectRef, recovered?: ReadonlySet<string>) => {
  const aside = new Set(recentChat(hub, r).flatMap((m) => m.interrupted ?? []));
  const open = chat(hub).open(r, recovered ? RECENT_CHAT_ROWS : undefined);
  return open.filter((m) => recovered?.has(m.messageId) || (forLead(m) && !aside.has(m.messageId)));
};

/**
 * Re-checks a queued `unanswered` wake at delivery: its text, for the messages whose ask waits to reach the lead
 * (`queued`) that still have no lead answer covering them (chat `open`), or undefined when there are none or the lead is
 * already mid-turn (which will either answer them or end and check again). A message answered while the ask waited
 * drops out of its text. When dropped for a running turn, its messages are `deferred`, so if that turn also leaves them
 * open they're asked once. The wake marks them `asked` once its send takes them (leads/lead_wakes.ts).
 */
export const dueAsk = (hub: Hub, r: ProjectRef, working = threadWorking(hub, r)): string | undefined => dueAskOf(hub, r, working)?.text;

/** `dueAsk`, with the ids of the messages its text asks for. */
export function dueAskOf(hub: Hub, r: ProjectRef, working = threadWorking(hub, r)): { text: string; ids: string[] } | undefined {
  const open = openFor(hub, r);
  const facts = factsOf(hub, r, open.map((m) => m.messageId));
  const queued = open.filter((m) => facts.get(m.messageId) === "queued");
  if (queued.length === 0) return undefined;
  // One person's at a time (`byAsker`): a turn runs on its asker's own accounts. The others' stay queued, and the end
  // of this turn asks for them (`owed`).
  const { now } = byAsker(hub, r, queued.map((m) => m.messageId));
  const due = queued.filter((m) => now.includes(m.messageId));
  const ids = due.map((m) => m.messageId);
  if (working) {
    setFact(hub, r, ids, "deferred");
    return undefined;
  }
  return { text: due.map(askLine).join("\n"), ids };
}

/** The lead thread's last end (a completed or stopped turn) before `seq`, in ms. */
function endedBefore(hub: Hub, r: ProjectRef, thread: ThreadRef, seq: number): number | undefined {
  const nodeProjectId = store(hub).checkoutGet(r, thread.machineId, "")?.nodeProjectId ?? r.projectId;
  const page = events(hub).projectPage({ machineId: thread.machineId, projectId: nodeProjectId }, seq, ["thread.completed", "thread.interrupted"], false, 200);
  const last = page.events.find((e: HubEvent) => (e.threadId ?? (e.data as { threadId?: unknown } | undefined)?.threadId) === thread.threadId);
  return last ? parseMs(last.at) : undefined;
}

/**
 * The project's first check with facts kept (asks.ts): a hub from before them read each turn's end as it came, so a
 * message older than the thread's end before this one was checked then. Those are `checked`, and a mark with no
 * message says the project's facts are kept from here, so the rest are owed as any message no end has checked.
 */
function firstCheck(hub: Hub, r: ProjectRef, thread: ThreadRef, seq: number, open: readonly ChatMessage[]): void {
  if (factsKept(hub, r)) return;
  const before = endedBefore(hub, r, thread, seq);
  const old = before === undefined ? [] : open.filter((m) => (parseMs(m.createdAt) ?? 0) <= before);
  setFact(hub, r, ["", ...old.map((m) => m.messageId)], "checked");
}

/**
 * The open messages of `open` a turn's end owes an ask, by their facts: one no end has checked yet, one deferred, and
 * one whose ask never reached the lead and isn't on its way (a restart dropped its wake, or its send failed).
 */
function owed(hub: Hub, r: ProjectRef, open: readonly ChatMessage[], facts: ReadonlyMap<string, Fact>): ChatMessage[] {
  let going: boolean | undefined;
  return open.filter((m) => {
    const fact = facts.get(m.messageId);
    if (fact === undefined || fact === "deferred") return true;
    if (fact !== "queued") return false;
    going ??= leads(hub).wakes.onItsWay(r, isAsk);
    return !going;
  });
}

/**
 * The person's open messages and their facts, after the project's first check; one not for the lead is `checked`, and
 * one whose queued ask the lead ran (`reconcileAsks`) is `asked`.
 */
function read(hub: Hub, r: ProjectRef, thread: ThreadRef, seq: number): { open: ChatMessage[]; facts: Map<string, Fact> } {
  const open = openFor(hub, r);
  firstCheck(hub, r, thread, seq, open);
  reconcileAsks(hub, r, thread);
  const others = chat(hub).open(r).filter((m) => !open.some((o) => o.messageId === m.messageId));
  const facts = factsOf(hub, r, [...open, ...others].map((m) => m.messageId));
  const unmarked = others.filter((m) => !facts.has(m.messageId)).map((m) => m.messageId);
  if (unmarked.length > 0) setFact(hub, r, unmarked, "checked");
  return { open, facts };
}

/**
 * At a completed turn of the project's lead (`thread`, ended by event `seq`), its replies landed: each of the person's
 * messages left with no answer covering it that no end checked yet, or deferred, is asked for once, all in one wake;
 * one an ask's run already took in is reported as a status/Activity event ending the wait. Returns true when it ended
 * the wait (caller updates chat state).
 */
export function unanswered(hub: Hub, r: ProjectRef, thread: ThreadRef, seq: number): boolean {
  leadWiring(hub).hooks.unansweredAsk ??= (p) => dueAskOf(hub, p);
  const { open, facts } = read(hub, r, thread, seq);
  const again = open.filter((m) => facts.get(m.messageId) === "asked");
  const fresh = owed(hub, r, open, facts);
  const last = again.at(-1);
  if (last) {
    chat(hub).activity(r, { kind: "lead", tone: "warning", label: NO_REPLY_LINE, endsWait: true, source: `unanswered:${last.messageId}` });
    setFact(hub, r, again.map((m) => m.messageId), "said");
  }
  if (fresh.length > 0) {
    setFact(hub, r, fresh.map((m) => m.messageId), "queued");
    leads(hub).wakes.trigger(r, { kind: "line", line: "unanswered", text: fresh.map(askLine).join("\n") });
  }
  return last !== undefined;
}

/**
 * At a completed turn read while the lead's next turn already runs (a wake or a queued input started it), which may
 * still answer what it left: the messages it would ask for wait, deferred, for the end of that turn, which asks them
 * once if they're still open, though they came before this turn's end.
 */
export function unansweredLater(hub: Hub, r: ProjectRef, thread: ThreadRef, seq: number): void {
  const { open, facts } = read(hub, r, thread, seq);
  const fresh = open.filter((m) => !facts.has(m.messageId));
  if (fresh.length > 0) setFact(hub, r, fresh.map((m) => m.messageId), "deferred");
}

/**
 * One person's Stop ended the lead's turn, and with it what waited behind it. What the others asked goes on by itself:
 * each of their messages the turn held (`cut`) or that no end has settled is asked for again, one person's at a time
 * (`dueAskOf`). What the presser asked (`own`) isn't, nor by the end of a turn that answers the others. `seq`: where the
 * events stood at the Stop.
 */
export function othersGoOn(hub: Hub, r: ProjectRef, thread: ThreadRef, seq: number, cut: ReadonlySet<string>, own: (m: ChatMessage) => boolean): void {
  if (openFor(hub, r).every(own)) return;
  leadWiring(hub).hooks.unansweredAsk ??= (p) => dueAskOf(hub, p);
  const { open, facts } = read(hub, r, thread, seq);
  const held = writeQueue(hub).heldChats(r, thread);
  const left = open.filter((m) => {
    const fact = facts.get(m.messageId);
    // One the queue here still holds goes by itself.
    return (cut.has(m.messageId) || fact === undefined || fact === "deferred" || fact === "queued") && !held.has(m.messageId);
  });
  const others = left.filter((m) => !own(m));
  if (others.length === 0) return;
  setFact(hub, r, left.filter(own).map((m) => m.messageId), "checked");
  setFact(hub, r, others.map((m) => m.messageId), "queued");
  leads(hub).wakes.trigger(r, { kind: "line", line: "unanswered", text: others.map(askLine).join("\n") });
}

/** The project's chat newest first, none held for the lead. */
function recentChat(hub: Hub, r: ProjectRef): ChatMessage[] {
  return hub.db
    .all<{ data: string }>("SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND held = 0 ORDER BY seq DESC LIMIT ?3", [
      r.machineId,
      r.projectId,
      RECENT_CHAT_ROWS,
    ])
    .map((row) => JSON.parse(row.data) as ChatMessage);
}

/**
 * Send Now (`message`, sent while the lead works on `thread`): the person's messages the running turn holds that no
 * reply answers yet, with what the turn's own Send Nows still carry, oldest first, which the stop may cut short. Stored on `message` before it goes
 * (`ChatMessage.interrupted`), so a restart, a failure or a queued send still knows them; never a message the model
 * hasn't received (one still queued for it gets its own turn), and never `message` itself.
 */
export function interrupting(hub: Hub, r: ProjectRef, thread: ThreadRef, message: ChatMessage): ChatMessage[] {
  const turn = turnMessages(hub, r, thread);
  const recent = turn ? recentChat(hub, r) : [];
  const open = waitingIds(recent);
  // A Send Now the turn holds may carry asks an earlier one pushed aside, its own turn cut before it named them: still
  // open, they are this turn's to account for too, so the chain's last answer names them all.
  const held = new Set(turn?.messageIds ?? []);
  for (const m of recent) if (turn!.messageIds.includes(m.messageId)) for (const id of m.interrupted ?? []) held.add(id);
  const cut = recent
    .filter((m) => m.author === "human" && m.messageId !== message.messageId && open.has(m.messageId) && held.has(m.messageId))
    .reverse();
  chat(hub).setInterrupted(
    message,
    cut.map((m) => m.messageId),
  );
  return cut;
}

/**
 * The chat's line for a message (`aside`) a Send Now (`now`) pushed aside that no reply named: it says no reply
 * confirmed what became of it, never that its work stopped or ran, and whose it is when another person wrote it.
 */
export const interruptedNotice = (aside: string, now: string, by?: string) =>
  `No reply has confirmed what became of ${by === undefined ? "your" : `${by}'s`} message "${aside}" after "${now}" was sent with Send Now. Some of its work may already have run, so check what was done before asking for it again.`;

/**
 * At a completed lead turn, the lead idle and the person's latest message answered: each message a Send Now pushed
 * aside (`interrupted`, on any message still carrying it) that no reply named gets one line in the chat's activity,
 * which stays in Activity; then the Send Now lets go of all it carried, named or said. No wake and no end of a wait:
 * the lead was told when the Send Now went in. True when a line went in.
 */
export function interruptedLeft(hub: Hub, r: ProjectRef): boolean {
  const c = chat(hub);
  const last = c.lastHuman(r);
  if (!last || c.isHeld(last) || !c.answered(r, last)) return false;
  const recent = recentChat(hub, r);
  const open = waitingIds(recent);
  let said = false;
  // A chain of Send Nows carries an ask on each: said once, after the first that pushed it aside.
  const told = new Set<string>();
  // Oldest first, so a burst of lines reads in the order the Send Nows went in.
  for (const m of [...recent].reverse()) {
    if (m.author !== "human" || !m.interrupted?.length) continue;
    const saidHere: string[] = [];
    for (const id of m.interrupted.filter((x) => open.has(x) && !told.has(x))) {
      told.add(id);
      const aside = recent.find((x) => x.messageId === id);
      if (!aside) continue;
      const by = aside.person?.personId === m.person?.personId ? undefined : writer(hub.db, aside.person);
      c.activity(r, { kind: "lead", tone: "warning", label: interruptedNotice(answerQuote(aside), answerQuote(m), by), source: `interrupted:${id}` });
      saidHere.push(id);
      said = true;
    }
    // Said, it waits no more: a restart's recap never hands it to the lead as a new ask, a marked reply to the Send Now or not.
    c.setInterrupted(m, [], saidHere);
  }
  return said;
}

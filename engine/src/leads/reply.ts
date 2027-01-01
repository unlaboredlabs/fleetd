// A lead's answer to a person mid-turn (the lead call `reply`, the node hub's): the lead,
// busy with other work, answers what a person asked at its next model step, and keeps working. Without it the answer
// waits for the turn's last text (./mirror.ts), behind every unrelated tool call of the turn.
//
// One owner, one voice: only the bot's lead, in its current session, mid-turn, and only to a person who waits on it.
// - Who: a lead call of the lead's own session (`caller.threadId` is the bot's current lead thread, on the machine the
//   call came through). A memory refresh, a thread a person started, or a session a fresh start or move replaced is
//   refused (`forbidden`, reason `not_lead`).
// - To whom (`eligible`): the person's messages that entered the running turn and no lead message answers yet. Entered:
//   bound to one of the turn's runs by the sender (`lead_run_inputs`, ./requester.ts: what actually went into a turn,
//   never the chat's badge); a turn of a recovery (`unknown`: a fresh session's backlog, an ask about an unanswered
//   message) takes every unanswered message its model was handed, those its own text asks about (`asked`) and the
//   one it was sent with (`sent`). Any other message still queued for the model never counts, by name or by default.
//   Unanswered: the hub's rule (./unanswered.ts `answers`): a lead message of words, no card, answers what came before
//   it, unmarked, or only the ids it names (`addressed`). Never a message to another bot.
// - What it answers: the ids its bubbles open with (`[m12] …`), each of them eligible; unmarked, the one eligible
//   message when there is exactly one, marked so as it posts. Several eligible and none named is refused: the lead
//   names which it answers, so a reply to A never counts as answering B, nor a message that came in after it. Nor
//   finished research: only a turn's last text settles that. The reply is stored with its ids (`addressed`).
// - Nothing eligible is refused (`invalid`, reason `not_waiting`), and so is a turn of background work alone: this is no
//   channel for progress or status. The lead answers in its final text instead, as before this call existed.
// - Once: a node's resend of the call is answered by its id first (./once.ts). Its source
//   `lead:<thread>:reply:<the turn's active run>:<the ids it answers, +-joined>:<sha256 of its words, 16 hex>` is the
//   chat's dedupe key on every instance, read before anything is posted (the hub's own key). The same words to the
//   same messages again in the same turn are the reply already posted, however the turn's runs sort; `[mA] Yes.` and
//   `[mB] Yes.` are two answers. Unmarked words the turn posted already are that reply while nobody waits, and refused
//   while someone does: a call again can't be told from an answer meant for the newer message.
// - As a final text posts: the same text rules (`leadText`: a made-up turn cut, `(quiet)` lines out), whom it is for,
//   its quotes, a mention's mirror. A turn's pending nudge is the turn's last text's, never a reply's
//   (../chat/messages.ts). The turn's last text, when it only repeats the turn's newest reply, naming no message that
//   reply didn't answer, with no message of the person's gone into the turn since, isn't posted again (./mirror.ts,
//   `echoes`); a later turn's same words always post.
// - The chat still says the lead works: a reply isn't the turn's end.
import { createHash } from "node:crypto";
import type { ChatMessage, ProjectRef } from "fleetd/contracts";
import { answerMarker, bubbleMarker, markAnswers, waitHint } from "fleetd/hub/chat/answers";
import { leadText } from "fleetd/hub/chat/history";
import { parts as partsOf, unshown } from "fleetd/hub/chat/parts";
import { asksQuestion } from "fleetd/hub/chat/rules";
import type { LeadCall, LeadCaller } from "fleetd/hub/lead_calls/types";
import { ToolError } from "fleetd/shared/errors";
import { LEAD_CALLS as PIN_LEAD_CALLS } from "fleetd/shared/wire_tags";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { eventsFirst, perInstance, type Service, type Tx } from "../area.ts";
import { ensureChat } from "../chat/flow.ts";
import { add, bySource, state, tellState } from "../chat/messages.ts";
import { ports as chatPorts } from "../chat/ports.ts";
import { addressedIds, quoteLeftovers } from "../chat/whom.ts";
import { computerRuns } from "../plugs.ts";
import { connectsLanded } from "./connects.ts";
import { leadGet } from "./lead_wakes.ts";
import { leadWorking } from "./mirror.ts";
import { active, type Origin } from "./requester.ts";

export const REPLY_OP = "reply";
export const REPLY_TEXT_MAX = 8000;
/** The person's messages looked back over for unanswered ones, newest first. */
const UNANSWERED_MAX = 50;
/** What the lead does after a reply posted. */
export const REPLY_NEXT = "Posted to the person now. Keep working on what you were doing; end your turn with only what is new since this reply, or (quiet).";

/** Refuses ids, of any bubble, that aren't of the person's messages waiting on the lead in this turn. */
function strays(ids: string[], waiting: string[]): void {
  const not = ids.filter((id) => !waiting.includes(id));
  if (not.length > 0) throw notWaiting(`${not.join(", ")} ${not.length === 1 ? "isn't a message" : "aren't messages"} of the person's waiting on you in this turn (waiting: ${waiting.join(", ")})`);
}

/** The ids every bubble of `words` opens with, as the chat records them; undefined for words naming none. */
const marked = (words: string) => addressedIds({ text: words, parts: partsOf(words) } as ChatMessage);

/** A reply's words, which key it: its text as the chat shows it, without the markers it opens with. */
export function replyWords(text: string): string {
  const marker = bubbleMarker(text);
  return (marker ? text.slice(marker.cut) : text).trim();
}
/** The 16 hex of a reply's words that key it. */
export const replyHash = (text: string) => createHash("sha256").update(replyWords(text)).digest("hex").slice(0, 16);
/** Every reply of the lead's session `threadId` starts with this. */
export const replyPrefix = (threadId: string) => `lead:${threadId}:reply:`;

const NONE_WAITING = "no message of the person's in this turn is waiting on you: they had an answer already, or this turn is background work";
const notWaiting = (message: string) => new ToolError("invalid", message, "Answer the person in your turn's final text instead.", "not_waiting");

/**
 * The person's messages in `r`'s chat no lead message answers yet, oldest first (ids `m<n>`): not held for a start,
 * not to another bot, not history; with whether the model was handed each (`queued` is not), and whether it is the
 * turn's (`bound`): one of `ids`. Those come before the newest others, however many wait. Only the turn's unless
 * `others`: looking for an answer to every message of a long chat takes seconds.
 */
async function unanswered(tx: Tx, r: ProjectRef, ids: string[], others: boolean): Promise<{ id: string; at: string | null; handed: boolean; bound: boolean }[]> {
  const rows = await tx<{ id: string; at: string | null; seq: number; handed: boolean; bound: boolean }[]>`
    select h.data ->> 'messageId' as id, h.data ->> 'createdAt' as at, h.seq::float8 as seq, coalesce(h.data ->> 'delivery', '') <> 'queued' as handed,
      h.data ->> 'messageId' = any(${tx.array(ids, "text")}) as bound
    from chat_messages h
    where h.machine_id = ${r.machineId} and h.project_id = ${r.projectId}
      and h.data ->> 'author' = 'human' and h.data -> 'history' is null and h.held = 0
      ${others ? tx`` : tx`and h.n = any(${tx.array(ids.map((id) => (/^m[1-9]\d{0,15}$/.test(id) ? Number(id.slice(1)) : 0)), "int8")})`}
      and not (h.data -> 'mentionFrom' is null and coalesce(jsonb_typeof(h.data -> 'mentions') = 'array' and jsonb_array_length(h.data -> 'mentions') > 0, false))
      and not exists (
        select 1 from chat_messages l where l.machine_id = h.machine_id and l.project_id = h.project_id and l.seq > h.seq
          and l.data ->> 'author' = 'lead' and l.data -> 'history' is null
          and l.data -> 'item' is null and btrim(coalesce(l.data ->> 'text', '')) <> ''
          and (not (l.data ? 'addressed') or l.data -> 'addressed' ? (h.data ->> 'messageId')))
    order by bound desc, h.seq desc limit ${ids.length + UNANSWERED_MAX}`;
  return rows.sort((x, y) => x.seq - y.seq);
}

/**
 * The lead's running turn on `threadId` (`turn`: its active run, the one its texts are written to, keying its replies;
 * `runs`: all of them) and the person's messages a reply in it may answer, oldest first, with when each was written
 * (`at`, by `ids`' order); undefined when no turn of the lead's runs. `boundOnly`: a recovery's too are only those
 * its run names, never the whole chat's.
 */
export async function eligible(tx: Tx, r: ProjectRef, threadId: string, via?: string, boundOnly = false): Promise<{ turn: string; runs: string[]; ids: string[]; at: (string | null)[] } | undefined> {
  const turn = await active(tx, r, threadId, via);
  if (!turn) return undefined;
  const inputRuns = [...turn.ids, ...turn.prior];
  const inputs = await tx<{ run_id: string; origin: Origin }[]>`select run_id, input::jsonb as origin from lead_run_inputs where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and thread_machine = ${turn.machine} and thread_id = ${threadId} and run_id = any(${tx.array(inputRuns, "text")})`;
  // `asked`: what the run's own text asks it to answer (a restarted lead's first turn), handed with it whatever became
  // of the send of each: one whose first turn was never recorded still shows queued. `sent`: the message a switch
  // sent them with, the turn's too.
  const bound = inputs.flatMap(({ origin }) => (origin.kind === "chat" ? origin.messageIds : origin.kind === "unknown" ? [...origin.asked ?? [], ...origin.sent ?? []] : []));
  const recovery = !boundOnly && inputs.some(({ run_id, origin }) => origin.kind === "unknown" && turn.ids.includes(run_id));
  const waiting = (await unanswered(tx, r, bound, recovery)).filter((m) => m.bound || (recovery && m.handed));
  return { turn: turn.run, runs: turn.ids, ids: waiting.map((m) => m.id), at: waiting.map((m) => m.at) };
}

/** The messages a tool result already said wait, on this instance. */
const hinted = perInstance(() => new Set<string>());

/** What a tool result of the lead's adds while the person waits for a first word in its running turn (the hub's `waitHint`). */
export async function personWaiting(service: Service, team: string, { projectRef: r, threadId, via }: LeadCaller): Promise<string | undefined> {
  const now = threadId === undefined ? undefined : await service.db.transaction(team, (tx) => eligible(tx, r, threadId, via, true));
  return now && waitHint(hinted(service), `${team}/${r.machineId}/${r.projectId}`, now.ids.map((id, i) => ({ id, sinceMs: Date.parse(now.at[i] ?? "") })), service.clock.now());
}

/** `reply`: posts the lead's answer to a waiting person now; refused unless it is the lead's and someone waits. */
export async function reply(service: Service, team: string, caller: LeadCaller, call: LeadCall): Promise<Record<string, unknown>> {
  const given = call.text;
  if (typeof given !== "string" || given.length === 0 || given.length > REPLY_TEXT_MAX) throw new ToolError("invalid", `text must be 1 to ${REPLY_TEXT_MAX} characters`);
  const text = leadText(given);
  if (replyWords(text) === "") throw new ToolError("invalid", "the reply has no words for the person ((quiet) posts nothing)", "Give the answer itself, or leave it to your final text.");
  const r = caller.projectRef;
  const { clock } = service;
  // A linked node's runs, with the run each was carried on into, live in its followed view: read outside the transaction.
  // Null when it can't be read now: not read as no runs.
  const linked = caller.via !== undefined && caller.via !== RUNNER_ID && caller.threadId !== undefined
    ? await import("../tasks/executor/index.ts").then(({ executors }) => executors(service).views.runs(team, { machineId: caller.via!, threadId: caller.threadId! })).catch(() => null)
    : undefined;
  return await service.db.transaction(team, async (tx) => {
    // The events counter first, as every chat writer takes it, then the lead's row: a fresh start or move that
    // replaces the session waits for this reply, or this reply sees the new session and is refused.
    await eventsFirst(tx);
    const lead = caller.agent.kind === "lead" && caller.threadId !== undefined ? await leadGet(tx, r, "share") : undefined;
    if (!lead || lead.threadId !== caller.threadId) {
      throw new ToolError("forbidden", "only the bot's lead, in its current session, replies to the person mid-turn", "Answer in your final text.", "not_lead");
    }
    const threadId = lead.threadId;
    const now = await eligible(tx, r, threadId, caller.via);
    if (!now) throw notWaiting("your turn isn't running on fleetd's side, so there is no one to answer mid-turn");
    await ensureChat(tx, clock, r);
    // The same words to the same messages in this turn: the reply already posted. Keyed by any run of the turn, should
    // its active run have moved since: one turn, one reply to the same words for the same messages.
    // Every bubble's opening ids, as the chat records them (`addressedIds` over its parts), so a later bubble never
    // names a message unchecked; text that doesn't open with ids is unmarked, as the hub reads it.
    const named = answerMarker(text) ? marked(text) : undefined;
    const hash = replyHash(text);
    // The turn's runs, and those a steer or Send Now cut that it carried on (`supersededBy`): their replies are this turn's.
    const edges = linked !== undefined ? linked : (await tx<{ id: string; supersededBy: string }[]>`select run_id as id, info ->> 'supersededBy' as "supersededBy" from ${computerRuns(tx)} r
      where session_id = ${threadId} and info ? 'supersededBy'`);
    const order = [...new Set([now.turn, ...now.runs, ...now.runs.flatMap((run) => carriedInto(run, edges ?? []))])];
    const posted = async (ids: string[]) => {
      for (const run of order) {
        const hit = await bySource(tx, r, `${replyPrefix(threadId)}${run}:${ids.join("+")}:${hash}`);
        if (hit) return { messageId: hit.messageId, next: REPLY_NEXT };
      }
      return undefined;
    };
    // The turn's latest reply in these words, whomever it answered.
    const sameWords = async () =>
      (
        await tx<{ id: string; addressed: string[] | null }[]>`select data ->> 'messageId' as id, data -> 'addressed' as addressed from chat_messages
          where machine_id = ${r.machineId} and project_id = ${r.projectId} and starts_with(source, ${replyPrefix(threadId)})
            and split_part(substr(source, ${replyPrefix(threadId).length + 1}), ':', 1) = any(${tx.array(order, "text")}) and right(source, 17) = ${`:${hash}`}
          order by seq desc limit 1`
      )[0];
    let ids: string[];
    let words = text;
    if (named !== undefined) {
      const again = await posted(named);
      if (again) return again;
      if (now.ids.length === 0) throw notWaiting(NONE_WAITING);
      strays(named, now.ids);
      ids = named;
    } else if (now.ids.length === 1) {
      // Unmarked, it answers the one message waiting now, marked as the lead would mark it (whom it answers is stored,
      // `addressed`, and its quote shown as a marked final's is, by the chat's own stamp), and is keyed as that answer.
      // The same words already posted this turn to another message are refused: the lead calling again with them can't
      // be told from the lead meaning them for the new one, and neither a wrong answer nor "Posted" for one never posted
      // is right. Marked, they post. With the runs a Send Now cut unread, those words may be there: refused the same way.
      if (edges === null) {
        throw new ToolError("invalid", `this turn's earlier replies can't be read now, and [${now.ids[0]}] waits on you`, "Open with the [mN] of each waiting message they answer.");
      }
      words = `[${now.ids[0]}] ${text}`;
      ids = marked(words) ?? now.ids;
      strays(ids, now.ids);
      const again = await posted(ids);
      if (again) return again;
      const earlier = await sameWords();
      if (earlier) {
        const to = (earlier.addressed ?? []).map((id) => `[${id}]`).join(" ");
        throw new ToolError("invalid", `these words already answered ${to || "the person"} in this turn, and [${now.ids[0]}] waits on you`, "Open with the [mN] of each waiting message they answer too.");
      }
    } else if (now.ids.length === 0) {
      // Nobody waits: the same words again in this turn are the reply already posted (a node's resend of the call
      // itself is answered by its id first, ./once.ts).
      const hit = await sameWords();
      if (hit) return { messageId: hit.id, next: REPLY_NEXT };
      throw notWaiting(NONE_WAITING);
    } else {
      throw new ToolError("invalid", `${now.ids.length} of the person's messages wait on you: ${now.ids.map((id) => `[${id}]`).join(" ")}.`, "Open with the [mN] of each one this answers.");
    }
    const source = `${replyPrefix(threadId)}${now.turn}:${ids.join("+")}:${hash}`;
    const added = await add(tx, clock, r, { author: "lead", text: words, source, createdMs: clock.now() }, chatPorts(service).attachments);
    if (added.created) {
      console.log(`leads: a mid-turn reply landed (${r.machineId}/${r.projectId}, message ${added.message.messageId}, for ${ids.join(" ")})`);
      await connectsLanded(tx, service, r, added.message);
      // Still at work: the reply isn't the turn's end.
      await tellState(tx, clock, await state(tx, clock, r, await leadWorking(tx, r)));
    }
    // A block that didn't show is this turn's to fix, before the person looks.
    const told = unshown(words);
    return { messageId: added.message.messageId, next: told?.failed ? `Posted to the person, but${told.line.slice(1)}, in your final text.` : REPLY_NEXT };
  });
}

/**
 * For ./calls.ts: `reply`, answered when the fleetd package's lead calls have it: a node of a package without it can't
 * send it, and the dispatcher answers no op the package lacks.
 */
export const LEAD_CALLS: Record<string, (service: Service, team: string, caller: LeadCaller, call: LeadCall) => Promise<Record<string, unknown>>> = (PIN_LEAD_CALLS as readonly string[]).includes(REPLY_OP)
  ? { [REPLY_OP]: (service, team, caller, call) => reply(service, team, caller, call) }
  : {};

/**
 * The runs of the turn of a text of `run`: it, and each run a steer or Send Now carried into it (`supersededBy`, as
 * ./mirror.ts reads a steer's predecessor as in its successor's turn). None for a text of no run.
 */
export function carriedInto(run: string | undefined, runs: readonly { id: string; supersededBy?: string }[]): string[] {
  if (run === undefined) return [];
  const byId = new Map(runs.map((x) => [x.id, x]));
  // Each link is checked before it is followed: the run carried into needn't be among `runs` itself.
  const reaches = (id: string) => {
    let at = byId.get(id);
    for (let hops = 0; at?.supersededBy !== undefined && hops < 50; hops++) {
      if (at.supersededBy === run) return true;
      at = byId.get(at.supersededBy);
    }
    return false;
  };
  return [run, ...runs.filter((x) => x.id !== run && reaches(x.id)).map((x) => x.id)];
}

/** One of the person's messages after a reply, and its send's run, for ./mirror.ts to say whether its turn took it. */
export type After = { id: string; run: string | null; held: string };

/**
 * Whether `thread`'s turn's last text `text`, written in a turn of `runs` (`carriedInto`), only repeats a reply of that
 * turn (./mirror.ts posts it once, as the reply). A text of another turn, or of no run, never does. Naming messages (the
 * ids opening any of its bubbles), it repeats a reply of the turn in the same words that answered every one of them,
 * whichever reply is newest and whoever wrote since: it can't answer another. One reply covers them all, never several
 * together: `[mA] Yes.` after `[mB] Yes.` is A's answer, and after `[mA] Yes.` then `[mB] Nothing.` A's reply again.
 * Unmarked, it repeats the turn's newest reply while no message of the person's went into the turn after it
 * (`reached`): the same words then are an answer to that message. A message still waiting for the model, or sent to a
 * turn after this one, the text never saw. No clock is read: a reply is a call of the turn, so before its last text.
 */
export async function echoes(tx: Tx, r: ProjectRef, threadId: string, text: string, runs: string[], reached: (people: After[]) => Promise<boolean>): Promise<boolean> {
  if (runs.length === 0) return false;
  const prefix = replyPrefix(threadId);
  const parts = partsOf(text);
  const final = { text, parts } as ChatMessage;
  const named = addressedIds(final) ?? [];
  markAnswers(final, () => undefined);
  const repeats = (reply: ChatMessage) => {
    if (reply.text !== final.text) return false;
    return !final.parts?.some((part) => {
      if (!part.reply) return false;
      const posted = reply.parts?.find((before) => before.start === part.start && before.end === part.end);
      return (part.reply === "ask") !== asksQuestion(reply.text, [posted ?? { start: part.start, end: part.end }]);
    });
  };
  if (named.length > 0) {
    const same = await tx<{ data: ChatMessage }[]>`select data from chat_messages
      where machine_id = ${r.machineId} and project_id = ${r.projectId} and starts_with(source, ${prefix}) and split_part(substr(source, ${prefix.length + 1}), ':', 1) = any(${tx.array(runs, "text")})
        and data ->> 'text' = ${final.text}`;
    for (const { data } of same) {
      if (!repeats(data) || !named.every((id) => data.addressed?.includes(id))) continue;
      if (parts && (data.addressed?.length ?? 0) > 1) {
        const quoted = { ...data, text, parts };
        await quoteLeftovers(tx, [quoted]);
        const redirected = parts.some((part, index) => {
          const marker = !part.block && answerMarker(text.slice(part.start, part.end));
          if (!marker) return false;
          const original = data.parts?.[index]?.answers?.messageId;
          return original ? !marker.messageIds.includes(original) : quoted.parts?.[index]?.answers !== undefined;
        });
        if (redirected) continue;
      }
      return true;
    }
    return false;
  }
  const [last] = await tx<{ seq: string; data: ChatMessage }[]>`select seq, data from chat_messages
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and starts_with(source, ${prefix}) and split_part(substr(source, ${prefix.length + 1}), ':', 1) = any(${tx.array(runs, "text")})
    order by seq desc limit 1`;
  if (!last || !repeats(last.data)) return false;
  const people = await tx<After[]>`select data ->> 'messageId' as id, delivery_run_id as run, held from chat_messages
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq > ${last.seq}
      and data ->> 'author' = 'human' and data -> 'history' is null
      and not (data -> 'mentionFrom' is null and coalesce(jsonb_typeof(data -> 'mentions') = 'array' and jsonb_array_length(data -> 'mentions') > 0, false))`;
  return !(await reached(people));
}

// When research the person is still owed an answer for is settled, with no store behind it, so fleetd cloud's leads
// settle as a hub's do (owed.ts for a hub). On 2026-12-12 four researchers of one order finished by 12:58:30 UTC, and
// the person still had to ask at 13:04: their results had reached the lead, but in turns that answered other messages
// or posted nothing, and nothing kept the order's answer owed after that.
// A research order (its agents all `read`) whose agents have all ended owes the person one answer. Only a published
// reply attributed to the order settles it (`settledBy`), or the person stopping the order; never what a reply says, a
// close with nothing posted, a reminder going out, or a `(quiet)` turn. A reply is its own run's, by the run's id, never
// by when it landed: a reply that lands late settles its own run's work, never a later run's.
// - a run that closed the order and published a reply (the reply the "Done in…" stamp goes on): the lead's explicit
//   attribution, the one way to answer one of several orders asked for in one wake;
// - a run that began after the result was raised, whose input was that order's alone, with no person's message in it,
//   that published a reply. The input is the one the run was bound to when the log says (`boundTo`); a run bound to a
//   person's message, or to anything else, is never the order's, whatever its wakes were. A run already going when the
//   result was raised replied to what it had before.
// Anything else asks the lead once per newest result (`owedLine`), once the result was taken by a turn that ended and no
// later turn is still to come. Once it was asked, its reply is the answer whatever else came into the turn: the ask's own
// run's, or, while the order is open, any later run's. On 2026-12-24 answers given in a wake that named two orders, and
// in a reply to the person's message, were asked for again. A reply that may have been the answer before any ask (`told`:
// its run had the result among other things, or it settled an earlier result of the order) is confirmed by the lead
// closing the order, or by its adding nothing when asked.
// Still owed after its ask, an open order stays on the lead's state (`owedStateLine`) until the lead's next reply, with
// no further ask. A closed order can't be closed again, so its ask goes only in a wake of its own into no turn already
// running (`askAlone`), where the run's own reply is its answer; one asked while it was open and closed after with
// nothing posted is asked once more that way (`askSpent`). When that turn of its own still settles nothing (quiet, a
// reply that failed to land, or other news or a person's message that joined it), the person gets one line saying
// so, linked to the order where its results are saved (`undeliveredLine`), and nothing is asked again.
import type { LineKind } from "../api/lead_lines.ts";
import { oneLine } from "./text.ts";

/** The ask's line kind. */
export const OWED_LINE: LineKind = "research_owed";

/** Lines that carry one order's own news: a task's result or question, or the ask for research's answer. */
export const ORDER_LINES: ReadonlySet<string> = new Set(["task_result", "task_waiting", OWED_LINE]);

/** The wake line asking the lead, once, to answer the order's finished research; `closed`: the order is closed already,
 * and the wake is about it alone (`askAlone`); `told`: a reply may have given it (`settledBy`), so silence confirms it. */
export const owedLine = (workstreamId: string, title: string, closed = false, told = false) =>
  closed
    ? `- ${workstreamId}'s agents have all finished: ${oneLine(title, 80)}. ${workstreamId} is closed, but no reply giving its answer was published. Give the person its answer now, in your own words from the results (one message, not the reports); don't close it again. This wake is about ${workstreamId} alone, so your reply in this turn is its answer. If an earlier reply already gave it, say so in one short line instead of repeating it.`
    : told
      ? `- ${workstreamId}'s agents have all finished: ${oneLine(title, 80)}. If your replies haven't given the person its answer, give it now, in your own words from the results (one message, not the reports); if they have, don't repeat it: end with (quiet). Close ${workstreamId} if it is done.`
      : `- ${workstreamId}'s agents have all finished: ${oneLine(title, 80)}. No reply was published for this order. Give the person its answer now, in your own words from the results (one message, not the reports), and close ${workstreamId} if it is done. If an earlier reply already gave it, say so in one short line instead of repeating it.`;

/** The person's one line for a closed order whose ask of its own settled nothing: no verdict, no request to research
 * again, only where the results are. */
export const undeliveredLine = (workstreamId: string, title: string, throughMs: number) =>
  `${workstreamId} (${oneLine(title, 80)}): its research finished at ${new Date(throughMs).toISOString().slice(11, 16)} UTC, but no reply from the lead giving you its answer was confirmed. Its agents' results are saved in ${workstreamId}; open it to read them.`;

/** The lead state's line for an order still owed after its ask. */
export const owedStateLine = (workstreamId: string, throughMs: number) =>
  `${workstreamId} research answer owed: its agents finished ${new Date(throughMs).toISOString().slice(11, 16)} UTC and no reply for it was published; answer it`;

/** One wake a lead turn took in: the orders it was bound to, when every line of it was an order's (`lead.woken`'s
 * `orders`). */
export type OwedWake = { orders?: string[] };

/** A lead run as the settle rule reads it, from the log. */
export type OwedTurn = {
  /** The run's id, when the log says. */
  run?: string;
  /** The orders its input carried news of, alone or among others. */
  took?: string[];
  wakes: OwedWake[];
  /** The wakes that reached the run once it began (coalesced after its dispatch), when the log says when it began. */
  joined?: OwedWake[];
  /** A person's message came into the turn: one that joined it, not one that started a run of its own after it. */
  human: boolean;
  /** The run itself published a reply: its own last text landed in the chat (not `(quiet)`, not one that failed to
   * land), matched by the run's id. */
  replied: boolean;
  /** When the newest bubble the run's `reply` call posted mid-turn landed, on the hub's clock: its reply for a result
   * raised no later. */
  calledMs?: number;
  /** The orders the turn closed. */
  closed: string[];
  /** When the run began, on the hub's clock; undefined when the log doesn't say. */
  beganMs?: number;
  /** What the run's input was bound to, when the log says: the order whose lines alone it took, or null for anything
   * else (a person's message, several orders, an unknown input). Undefined: no binding recorded, read from its wakes. */
  boundTo?: string | null;
};

/** What the run did for `workstreamId`'s answer, owed for a result raised at `raisedMs` (the hub's clock): settled it
 * ("closed", "answered"), published a reply that may have been it ("told"), or nothing. `asked`: the run that
 * took the ask for it, and from when any reply answers that ask (an open order's). */
export function settledBy(turn: OwedTurn, workstreamId: string, raisedMs: number, asked?: { run?: string; fromMs?: number }): "closed" | "answered" | "told" | undefined {
  if (!turn.replied && !(turn.calledMs !== undefined && turn.calledMs >= raisedMs)) return undefined;
  if (turn.closed.includes(workstreamId)) return "closed";
  if (turn.beganMs === undefined) return undefined;
  if (asked?.run !== undefined && turn.run === asked.run) return "answered";
  if (asked?.fromMs !== undefined && turn.beganMs >= asked.fromMs) return "answered";
  if (turn.beganMs < raisedMs) return undefined;
  if (ownRun(turn, workstreamId)) return "answered";
  return turn.took?.includes(workstreamId) || turn.wakes.some((w) => w.orders?.includes(workstreamId)) ? "told" : undefined;
}

/** Whether the run was `workstreamId`'s alone: bound to it alone (unbound, woken for it alone), with no person's message
 * and nothing else joining it after it was dispatched. */
export function ownRun(turn: OwedTurn, workstreamId: string): boolean {
  if (turn.human) return false;
  const alone = (w: OwedWake) => w.orders?.length === 1 && w.orders[0] === workstreamId;
  return turn.boundTo !== undefined
    ? turn.boundTo === workstreamId && (turn.joined ?? []).every(alone)
    : turn.wakes.length > 0 && turn.wakes.every(alone);
}

/** How a closed order's ask of its own went, its run over with no reply that settled it (`settledBy`; `cut`: the run
 * failed or was interrupted rather than ending). "silent": the run was the order's alone and ended, the one dedicated
 * attempt, so the person is told where its results are. "disrupted": a person's message or other news came into it,
 * or it was cut: no attempt, the ask is given back and goes again alone. */
export const askOutcome = (turn: OwedTurn, workstreamId: string, cut: boolean): "silent" | "disrupted" =>
  !cut && ownRun(turn, workstreamId) ? "silent" : "disrupted";

/** Whether an ask for an owed answer goes only in a wake of its own, into no turn already running: the order is closed,
 * so no close can mark a reply as its answer, only a run bound to it alone (`settledBy`). Held back, it is asked again
 * at the next turn's end. An open order's ask goes with anything: a reply that closes it is its answer. */
export const askAlone = (state: string) => state !== "open";

/** Whether the one ask is spent: it reached the lead (`askedMs`) no earlier than the order's last close (`closedMs`).
 * One taken while the order was open, closed after with no reply attributed, is given back: it goes once more, alone. */
export const askSpent = (askedMs: number | null, closedMs: number | undefined) => askedMs !== null && (closedMs === undefined || askedMs >= closedMs);

/** `lead.woken`'s typed facts of a wake's triggers: the orders it was bound to, when every line was an order's own. */
export function wakeFacts(triggers: { kind: string; line?: string; workstreamId?: string }[]): { orders?: string[] } {
  const ordersOnly = triggers.length > 0 && triggers.every((t) => t.workstreamId !== undefined && (t.kind === "intent" || ORDER_LINES.has(t.line ?? "")));
  return ordersOnly ? { orders: [...new Set(triggers.map((t) => t.workstreamId!))] } : {};
}

/** An order is research when every agent of it, reviews aside, is a read agent. */
export const isResearch = (kinds: readonly string[]) => {
  const agents = kinds.filter((k) => k !== "review");
  return agents.length > 0 && agents.every((k) => k === "read");
};

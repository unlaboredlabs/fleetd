// When research the person is still owed an answer for is settled, with no store behind it, as the node
// hub settles it (its hub/leads/owed_rules.ts, whose shared lines are imported), here by the log's seqs and runs.
// A research order (its agents all `read`) whose agents have all ended owes the person one answer. Only a published
// reply attributed to the order settles it (`settledBy`), or the person stopping the order; never what a reply says, a
// close with nothing posted, a reminder going out, or a `(quiet)` turn. A reply is its own run's, by the run's id, never
// by when it landed or when the run began. Only a run that had the order's last result settles it (`carried`): the run
// of the send that carried that result's own line (by its fold), or of the order's ask, followed to the run that
// completed it when a later send took it over mid-turn. A send that carried an earlier result of the order, however late
// its run began, never does. Such a run settles it when (and, by its close alone, a later run whose own start and end
// are both logged, begun after a run that had the result ended: the lead had it, as when a person asks for it):
// - it closed the order and published a reply (the reply the "Done in…" stamp goes on): the lead's explicit
//   attribution, the one way to answer one of several orders carried in one wake;
// - its input was that order's alone, with no person's message in it, and it published a reply. The input is the one
//   the run was bound to when the log says (`boundTo`); a run bound to a person's message, or to anything else, is never
//   the order's, whatever its wakes were.
// A close counts only when it was made in the replying run itself (after its start), never an earlier run's.
// Anything else asks the lead once per newest result (`owedLine`), once the result was taken by a turn that ended and no
// later turn is still to come, and not while the order's agents are live again. Once it was asked, its reply is the
// answer whatever else came into the turn: the ask's own run's, or, while the order is open, any later run's (`replyAnswers`),
// so answers given in a multi-order wake or alongside a person's message are not asked for again. A reply that may have been the answer before any ask (`told`: its run had the result among other things, or it
// settled an earlier result of the order) is confirmed by the lead closing the order, or by its adding nothing when
// asked. Still owed after its ask, an open order stays on the lead's state (`owedStateLine`) until the lead's next
// reply, with no further ask. A closed one, which can't be closed again, is asked
// for alone (`askAlone`): its ask goes only in a wake with nothing else, to a lead not mid-turn, so the run is bound to
// it and its reply answers it; held back, it isn't spent. An ask taken while the order was open, then closed with
// nothing posted, is given back once (`askSpent`), and so is one whose run a person's message took or interrupted, or
// whose wake expired: only its own turn (`ownTurn`) is its chance. That turn is the ask's send's run, known by its
// request, its start logged or not and whatever routine news joined it as it went, another order's news aside
// (`askTaken`); its reply answers the order. A run that didn't complete (failed, interrupted, superseded) is no chance.
// An ask the queue gave up on, or whose runs had no person's message in them (failed, another order's news joined, a
// restart cut it), is given back once only: only the person's messages give it back again. That turn silent too, the person is told
// once that its answer didn't come (`undeliveredLine`), pointing at its saved results; nothing asks again. A quiet or unrelated turn never
// lets an answer go: only the person stopping the order, or the order gone, does (`retired`).
import { oneLine } from "fleetd/hub/leads/text";

/** The wake line asking the lead, once, to answer the order's finished research; `closed`: the lead closed it with no
 * reply, and this wake is about it alone (`askAlone`); `told`: a reply may have given it, so silence confirms it. */
export const owedLine = (workstreamId: string, title: string, closed = false, told = false) =>
  closed
    ? `- ${workstreamId} is closed, but no reply giving its answer was published: ${oneLine(title, 80)}. Its agents have all finished. Give the person its answer now, in your own words from the results (one message, not the reports); don't close it again. This wake is about ${workstreamId} alone, so your reply in this turn is its answer. If an earlier reply already gave it, say so in one short line instead of repeating it.`
    : told
      ? `- ${workstreamId}'s agents have all finished: ${oneLine(title, 80)}. If your replies haven't given the person its answer, give it now, in your own words from the results (one message, not the reports); if they have, don't repeat it: end with (quiet). Close ${workstreamId} if it is done.`
      : `- ${workstreamId}'s agents have all finished: ${oneLine(title, 80)}. No reply was published for this order. Give the person its answer now, in your own words from the results (one message, not the reports), and close ${workstreamId} if it is done. If an earlier reply already gave it, say so in one short line instead of repeating it.`;

/** Whether an ask made at `asked` (an event seq) is spent for an order closed at `closed` (its close's seq; undefined
 * while open): one taken while it was still open, then closed with nothing posted, is given back once. */
export const askSpent = (asked: number | null, closed: number | undefined) => asked !== null && (closed === undefined || asked >= closed);

/** One wake a lead turn took in: the orders it was bound to, when every line of it was an order's (`lead.woken`'s
 * `orders`), and every order any line of it named (its `workstreamIds`). */
export type OwedWake = { orders?: string[]; named?: string[] };

/** A lead run as the settle rule reads it, from the log. */
export type OwedTurn = {
  /** The run's id, when the log says. */
  run?: string;
  wakes: OwedWake[];
  /** A person's message came into the turn. */
  human: boolean;
  /** The run didn't complete: its end, or the session's runs, say it failed, was interrupted or superseded. It was
   * no chance to answer. */
  cut?: boolean;
  /** The run failed (its end, or the session's runs, say so): the lead couldn't answer, and may fail again. */
  failed?: boolean;
  /** The run itself published a reply: its own last text landed in the chat (not `(quiet)`, not one that failed to
   * land), matched by the run's id. */
  replied: boolean;
  /** The orders the run closed after it began. */
  closed: string[];
  /** Of `closed`, those surely this run's (another run went in its window too): only these answer by closing.
   * Undefined: all of `closed`. */
  credited?: string[];
  /** The seq of the run's own start, when its start and its end are both logged with no other run's between. */
  startSeq?: number;
  /** When the run began, on the hub's clock; undefined when the log doesn't say. */
  beganMs?: number;
  /** What the run's input was bound to, when the log says: the order whose lines alone it took, or null for anything
   * else (a person's message, several orders, an unknown input). Undefined: no binding recorded, read from its wakes. */
  boundTo?: string | null;
  /** The wakes logged while the run went, which may have joined it: a run bound to an order is that order's alone only
   * when each of these is too. */
  joined?: OwedWake[];
};

/** How the run settled `workstreamId`'s answer, or undefined when it didn't. `carried`: the run had the order's last
 * result or its ask (its send's run, or the run that took that run over); `askRun`: a closed order's ask's run;
 * `after`: the run's own start and end are logged (`startSeq`), and a run that had the result ended before that start,
 * so the lead had it: its close with its reply answers it; `replyAnswers`: the lead was asked, and this run's reply is
 * the ask's answer whatever else came into it. "told": it may have been the answer, among other things. */
export function settledBy(turn: OwedTurn, workstreamId: string, carried: boolean, askRun?: string, after = false, replyAnswers = false): "closed" | "answered" | "told" | undefined {
  if (!turn.replied) return undefined;
  const asked = replyAnswers || askTaken(turn, workstreamId, askRun);
  if (!carried && !asked) return after && turn.closed.includes(workstreamId) ? "closed" : undefined;
  if ((turn.credited ?? turn.closed).includes(workstreamId)) return "closed";
  if (asked) return "answered";
  return !turn.human && tookAlone(turn, workstreamId) ? "answered" : "told";
}

/** Whether the run was order `workstreamId`'s own turn to answer: it began on the log, took that order's input alone,
 * and no person's message came into it. */
export const ownTurn = (turn: OwedTurn, workstreamId: string, askRun?: string) =>
  !turn.cut && (askTaken(turn, workstreamId, askRun) || (!turn.human && turn.beganMs !== undefined && tookAlone(turn, workstreamId)));

/** Whether the run is the one a closed order's ask went as (`askRun`: its send's run, by its request), with no person's
 * message in it: the lead had that ask, its start logged or not (a machine back from away), whatever routine news a
 * busy session took in as it went. Not when another order's news joined it (routine news waits for the ask's turn, so
 * only a node that doesn't hold it sends one), or it closed another order: its reply may be that order's alone. */
const askTaken = (turn: OwedTurn, workstreamId: string, askRun: string | undefined) =>
  askRun !== undefined && turn.run === askRun && (turn.boundTo === undefined || turn.boundTo === workstreamId) &&
  !turn.human && !turn.cut && turn.closed.every((w) => w === workstreamId) &&
  (turn.joined ?? turn.wakes).every((wake) => (wake.named ?? []).every((w) => w === workstreamId));

/** Whether the run's input was order `workstreamId`'s alone: by its binding when the log says, else by its wakes. Not
 * when it closed another order: its reply may be that order's alone (one the lead's state listed as owed). */
export function tookAlone(turn: OwedTurn, workstreamId: string): boolean {
  const its = (w: OwedWake) => w.orders?.length === 1 && w.orders[0] === workstreamId;
  if (!turn.closed.every((w) => w === workstreamId)) return false;
  return turn.boundTo !== undefined ? turn.boundTo === workstreamId && (turn.joined ?? []).every(its) : turn.wakes.length > 0 && turn.wakes.every(its);
}

/** Whether an answer owed for an order in `state` is let go with no reply: the person stopped the order, or it is gone.
 * A quiet or unrelated turn after its ask is no answer. */
export function retired(state: string | undefined): boolean {
  return state === undefined || state === "stopped";
}

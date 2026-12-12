// Research the person hasn't had an answer to, with no store behind it, so fleetd cloud's leads keep it as a hub's do
// (owed.ts for a hub). On 2026-12-12 four researchers of one order finished by 12:58:30 UTC, and the person still had
// to ask at 13:04: their results had reached the lead, but in turns that answered other messages or posted nothing,
// and nothing kept the order's answer owed after that. A research order (its agents all `read`) whose agents have all
// ended owes the person one answer. Only a published reply attributed to the order settles it, or the person stopping
// the order; never what a reply says, a close with nothing posted, a reminder going out, or a `(quiet)` turn:
// - the run that closed the order published its own reply (the reply the "Done in…" stamp goes on);
// - a run begun after the order's last result was raised, with no person's message in it, whose every wake was that
//   order's alone (or whose bound input was the order), published its own reply.
// A reply counts for the run that wrote it, by run id, never by when it landed. Anything else asks the lead once per
// newest result (`researchOwedLine`); still owed after that, the order stays on the lead's state (`owedStateLine`) with
// no further ask. An ask naming several orders settles only those its reply's run closes.
import { oneLine } from "./text.ts";

/** The trigger's LineKind, as both stores raise it. */
export const RESEARCH_OWED = "research_owed";

/** The wake line asking the lead, once, to answer the order's finished research. */
export const researchOwedLine = (workstreamId: string, title: string) =>
  `- ${workstreamId}'s agents have all finished: ${oneLine(title, 80)}. No reply was published for this order: one that mixed in other messages or news doesn't count. Give the person its answer now, in your own words from the results (one message, not the reports), and close ${workstreamId} in this turn if it is done. If an earlier reply already gave it, close ${workstreamId} now with a short line saying so. When this wake names other orders too, only closing it with your reply marks it answered. Until then your state lists it as owed.`;

/** The lead state's line for an order still owed after its ask. */
export const owedStateLine = (workstreamId: string, throughMs: number) =>
  `${workstreamId} research answer owed: its agents finished ${new Date(throughMs).toISOString().slice(11, 16)} UTC and no reply for it was published; answer it and close it`;

/** One wake a lead run took in: the orders it was bound to, when every line of it was an order's. */
export type OwedWake = { orders?: string[] };

/** A lead run as the settle rule reads it, from the log. */
export type OwedTurn = {
  wakes: OwedWake[];
  /** A person's message came into the run. */
  human: boolean;
  /** The run's own reply landed in the chat, final (not `(quiet)`, not one that failed to land, not another run's). */
  replied: boolean;
  /** The orders the run closed. */
  closed: string[];
  /** When the run began, on the store's clock; undefined unknown. */
  beganMs?: number;
  /** The order the run's input was bound to, when it was one order's alone. */
  boundTo?: string;
};

/** How the run settled `workstreamId`'s answer, owed since `raisedMs` (the store's clock), or undefined when it didn't. */
export function settledBy(turn: OwedTurn, workstreamId: string, raisedMs: number): "closed" | "answered" | undefined {
  if (!turn.replied) return undefined;
  if (turn.closed.includes(workstreamId)) return "closed";
  // A run already going when the result was raised replied to what it had before.
  if (turn.human || turn.beganMs === undefined || turn.beganMs < raisedMs) return undefined;
  const alone = turn.wakes.length > 0 && turn.wakes.every((w) => w.orders?.length === 1 && w.orders[0] === workstreamId);
  return alone || turn.boundTo === workstreamId ? "answered" : undefined;
}

/** An order is research when every agent of it, reviews aside, is a read agent. */
export const isResearch = (kinds: readonly string[]) => {
  const agents = kinds.filter((k) => k !== "review");
  return agents.length > 0 && agents.every((k) => k === "read");
};

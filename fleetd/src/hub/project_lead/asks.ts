// One project's ask of another, without the hub (bridge.ts carries them): what its lead is told at the end, how long
// the same words count as a retry, how many asks project_asks lists, and when a pair of leads that only texts is held.
import type { LeadText } from "../../shared/contracts.ts";

/** How long the same words to the same project count as a retry of the first ask, not a new one. */
export const RETRY_MS = 10 * 60 * 1000;
/** The most asks project_asks lists. */
export const ASKS_MAX = 100;
/**
 * The runaway guard: two bots' leads that trade this many texts in a row, both ways together, with no person's message,
 * no order opened and no agent started in either bot in between, are held until one of those happens.
 */
export const PAIR_RUNAWAY = 20;

/** The line both chats get when a pair is held: `a` sent the text that reached PAIR_RUNAWAY. */
export const heldLine = (a: string, b: string) =>
  `${a}'s and ${b}'s leads traded ${PAIR_RUNAWAY} texts in a row with no message from you, no order and no agent in between, so fleetd holds their texts. They resume once you write in either chat, or either bot opens an order or starts an agent.`;

/** What a lead is told at the end of another bot's lead's text: what it is, how to answer it, and how to open work for it. */
export function leadFooter(from: string, lead: LeadText): string {
  const h = lead.handle;
  const what = lead.reply !== undefined ? `${from}'s reply to your ${lead.reply}, as ${h}` : `Text ${h} from the lead of ${from}`;
  return `(${what}. Answer with project_message reply: "${h}" only when the work needs an answer; a heads-up, a thanks or an agreement needs none. If you judge it worth an order, pass asked: "${h}" to brief, so ${from} hears when it lands. The human sees this exchange in your chat already: never retell it, and end the turn with (quiet) unless they must act or decide.)`;
}

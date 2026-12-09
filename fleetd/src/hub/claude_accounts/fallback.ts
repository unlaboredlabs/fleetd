// A person's plan hit its usage limit and their work went on on the workspace's key (the node's
// SessionSummary.keyFallback): the thread's account moves to the key, and Usage gets one line saying so, a
// usage.key_fallback event. fleetd cloud records the same from its own runners with these.
import type { KeyFallbackData } from "../../shared/contracts.ts";
import type { KeyFallback } from "../../shared/sessions.ts";
import { modelAccountKey } from "./setup.ts";

/** Each provider's plan, as a person reads it. */
const PLAN: Record<string, string> = { claude: "Claude", google: "Google", openai: "ChatGPT" };

/** The line Usage shows: "Ran on the workspace key: Bob's Claude plan hit its limit." */
export const keyFallbackText = (provider: string, name: string): string =>
  `Ran on the workspace key: ${name}'s ${PLAN[provider] ?? provider} plan hit its limit.`;

/** What a thread whose account `was` (as thread_accounts keeps it) records for a session that moved to the key: its
 * new account key and the event's data. Undefined once recorded, so a node's later summaries add nothing. */
export function keyFallbackMove(was: string | undefined, fallback: KeyFallback, name: string): { account: string; data: KeyFallbackData } | undefined {
  const account = modelAccountKey(fallback.provider, { kind: "hub" });
  if (was === account) return undefined;
  return { account, data: { personId: fallback.personId, provider: fallback.provider, text: keyFallbackText(fallback.provider, name) } };
}

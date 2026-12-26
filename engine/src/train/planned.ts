// The abilities an instance lists in `instances.abilities` (src/instance.ts), and the question whether every live one
// lists an ability: work an instance of an older release would do wrong waits until none is live.
import { SCHEMAS, TOOLS } from "fleetd/tools";
import type { Tx } from "../area.ts";
import { DEAD_SECONDS } from "../liveness.ts";

/** The ability an instance lists when it never reviews a Change with a plan by a review of its own. */
export const REVIEW_PLANS = "review_plans";
export const REVIEW_CANDIDATE = "review_candidate";

/** The ability an instance lists when it enforces a person's required reviewers (./plan.ts `mandated`). */
export const REVIEW_MANDATES = "review_mandates";
export const REVIEW_FUNDING = "review_funding";
export const REVIEW_PARTIAL = "review_partial";
export const REVIEW_DELIVERY = "review_delivery";
export const REVIEW_AUTO_WAIT = "review_auto_wait";
export const REVIEW_LIMIT_NOTICE = "review_limit_notice";
export const REVIEW_KEY_DISPATCH = "review_key_dispatch";
export const REVIEW_AMEND = "review_amend";
export const REVIEW_AMEND_REVISION = "review_amend_revision";
export const amendmentContract = Object.hasOwn(TOOLS, REVIEW_AMEND) && ["PrCouncilAsk", "ReviewChooseInput"].every((name) => {
  const properties = SCHEMAS.$defs[name]?.properties as Record<string, { type?: string }> | undefined;
  return properties?.revision?.type === "string";
});

/** Whether every live instance lists `ability`. */
export async function everyInstance(tx: Tx, ability: string): Promise<boolean> {
  const [row] = await tx<{ behind: boolean }[]>`select exists (select 1 from instances where seen_at > now() - make_interval(secs => ${DEAD_SECONDS})
    and not (${ability} = any(abilities))) as behind`;
  return row?.behind === false;
}

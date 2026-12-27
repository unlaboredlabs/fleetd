// The work ledger's pure rules, the hub's own, from the fleetd package: hub/work/check.ts and intent.ts (how new work is
// matched against the work in flight), claim_rules.ts (how work_claim decides and answers, its words and limits),
// claims.ts (how long a claim lasts, how it ends) and elsewhere.ts (how far back landings are shown). Only what the
// hub keeps beside its SQLite is here: how many rows the view reads per project (hub/work/index.ts) and when two
// scopes are one (hub/work/store.ts).
import type { WorkScope } from "fleetd/hub/work/repo_key";

export { cap } from "fleetd/hub/api/refusals";
export { addDeclared, matcherKeys, matcherScope, matchesIn, projectOwner } from "fleetd/hub/work/check";
export {
  answer,
  asciiLower,
  checkInput,
  DEFAULT_BASE,
  decide,
  describe,
  intentOf,
  isMine,
  ITEMS_MAX,
  LANDINGS_MAX,
  MATCHES_MAX,
  observedOf,
  ownerOf,
  recentLanding,
  type Refusal,
  visible,
  withClaims,
} from "fleetd/hub/work/claim_rules";
export { CLAIM_TTL_MS, ended, EXPIRED_SHOWN_MS, onRepo } from "fleetd/hub/work/claims";
export { type Landed, LANDINGS_SHOWN_MS } from "fleetd/hub/work/elsewhere";
export { intent } from "fleetd/hub/work/intent";
export type { WorkScope };

/** Tasks and Changes read per project for the view. */
export const PROJECT_ROWS = 200;

export const sameScope = (a: WorkScope | undefined, b: WorkScope | undefined) =>
  a !== undefined && b !== undefined && a.repoKey === b.repoKey && a.base === b.base;

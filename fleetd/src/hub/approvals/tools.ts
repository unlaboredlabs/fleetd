// The person's tools on requests: secret_submit, approval_answer, sign_in_dismiss,
// requests_list. The lead's calls that open and withdraw them are in lead_calls.ts.
import type { HumanRequest } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { allows } from "../auth/index.ts";
import { touchesVersion } from "../chat/about.ts";
import { requestsFor } from "../chat/whom.ts";
import { dbStamp } from "../store/table_version.ts";
import { type ApprovalCaller, approvals } from "./index.ts";

const requestsListCache = new WeakMap<Hub, { stamp: string; entries: Map<string, HumanRequest[]> }>();
const REQUESTS_CACHE_MAX = 16;

export function register(tools: Registry): void {
  tools.add("secret_submit", async (hub, caller, input) => {
    if (typeof input.requestId !== "string" || typeof input.sealed !== "string") {
      throw new ToolError("invalid", "secret_submit takes requestId and sealed.");
    }
    return (await approvals(hub).submitSecret(who(caller), input.requestId, input.sealed, input.save === true)) as never;
  });
  tools.add("approval_answer", async (hub, caller, input) => {
    if (typeof input.requestId !== "string" || (input.decision !== "approve" && input.decision !== "deny")) {
      throw new ToolError("invalid", "approval_answer takes requestId and decision (approve or deny).");
    }
    const message = typeof input.message === "string" ? input.message : undefined;
    const request = await approvals(hub).answer(who(caller), input.requestId, input.decision === "approve", message, input.confirmationId);
    return { request };
  });
  tools.add("sign_in_dismiss", async (hub, caller, input) => {
    if (typeof input.requestId !== "string") throw new ToolError("invalid", "sign_in_dismiss takes requestId.");
    return { request: await approvals(hub).dismissSignIn(who(caller), input.requestId) };
  });
  tools.add("requests_list", (hub, caller, input) => {
    if (input.projectRef) requireRole(caller, "read", input.projectRef.machineId);
    const limit = input.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ToolError("invalid", "limit is 1 to 100.");
    const stamp = `${dbStamp(hub.db.conn)}:${touchesVersion(hub)}`;
    const cacheKey = `${input.projectRef ? `${input.projectRef.machineId}\0${input.projectRef.projectId}` : "*"}|${input.state ?? "*"}|${limit}`;
    let cached = requestsListCache.get(hub);
    if (cached?.stamp === stamp) {
      const hit = cached.entries.get(cacheKey);
      if (hit !== undefined) {
        return { requests: hit.filter((r) => allows(caller, "read", r.projectRef.machineId)) };
      }
    } else {
      cached = { stamp, entries: new Map() };
      requestsListCache.set(hub, cached);
    }
    const listed = approvals(hub).list({
      projectRef: input.projectRef,
      states: input.state ? [input.state] : undefined,
      limit,
    });
    // An open one says whom it waits on, so each app marks only its own person's.
    const openIdx: number[] = [];
    const openReqs: HumanRequest[] = [];
    for (let i = 0; i < listed.length; i++) {
      const r = listed[i]!;
      if (r.state === "open") {
        openIdx.push(i);
        openReqs.push(r);
      }
    }
    const { persons, usedClock } = requestsFor(hub, openReqs);
    const enriched: HumanRequest[] = listed.slice();
    for (let j = 0; j < openIdx.length; j++) {
      const person = persons[j];
      if (person) enriched[openIdx[j]!] = { ...enriched[openIdx[j]!]!, for: person };
    }
    if (!usedClock) {
      if (cached.entries.size >= REQUESTS_CACHE_MAX) {
        const oldest = cached.entries.keys().next().value;
        if (oldest !== undefined) cached.entries.delete(oldest);
      }
      cached.entries.set(cacheKey, enriched);
    }
    return { requests: enriched.filter((r) => allows(caller, "read", r.projectRef.machineId)) };
  });
}

/** A tool's caller in approvals' terms. */
export const who = (caller: Caller): ApprovalCaller => ({
  human: caller.kind === "human",
  name: caller.name,
  ...(caller.person ? { person: caller.person } : {}),
  allowsOperate: (m) => allows(caller, "operate", m),
});

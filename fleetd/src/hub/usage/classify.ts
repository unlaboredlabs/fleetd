// Usage limits from what the node reports about a failed run: its failure class, reset time and model.
// The node's runner decides them; this only maps them. Pure.
import type { HubEvent, ModelStop } from "../../shared/contracts.ts";
import { LONG_COOLDOWN_MS, resetMs } from "../../shared/limit_text.ts";
import { isoMs, parseMs } from "../store/time.ts";
import { accountStop } from "./stop.ts";

export type UsageClass = "usage_limit" | "rate_limit" | "pool_exhausted";

export type LimitInput = {
  /** The node's failure class (`usage_limit`, `rate_limit`, `pool_exhausted`, `other`, ...). */
  errorClass?: string;
  /** The node's reset time for the limit. */
  resetAt?: string;
  /** When the run failed; fallback resets count from here. */
  at: string;
  /** The session's model. */
  model?: string;
  /** The model the failure names, which wins over the session's: only a gateway's words name one. */
  failureModel?: string;
  /** The failure's words, and the login the run was on (by key): what tells a refusal only a person can end. */
  message?: string;
  account?: string;
};

export type Limit = {
  class: UsageClass;
  /** The reset the node read off the failure; absent when it named none. */
  resumeAt?: string;
  model?: string;
  /** A proxy in front of the login decided it. */
  proxy: boolean;
  /** Not a limit that resets: the login was refused for something only a person can end (./stop.ts). It holds the
   * login's work as a limit does, whatever the model. */
  stop?: ModelStop;
};

/** The limit behind a failure, or undefined for an ordinary failure. A reset not after the failure counts as none. */
export function classifyLimit(input: LimitInput): Limit | undefined {
  const failureModel = input.failureModel ? input.failureModel : undefined;
  const model = failureModel ?? (input.model ? input.model : undefined);
  const proxy = failureModel !== undefined;
  const withModel = (l: Limit): Limit => (model !== undefined ? { ...l, model } : l);
  const atMs = parseMs(input.at) ?? 0;
  const reset = input.resetAt === undefined ? undefined : parseMs(input.resetAt);
  const resets = reset !== undefined && reset > atMs;
  // A gateway's own words (a failure that names a model) are its pool's, never the account's.
  const stop = proxy || input.message === undefined ? undefined : accountStop(input.errorClass, input.message, model, input.account, resets);
  if (stop && input.errorClass !== "signed_out") return withModel({ class: "usage_limit", proxy, stop });
  let cls: UsageClass;
  switch (input.errorClass) {
    case "pool_exhausted":
    case "usage_limit":
    case "rate_limit":
      cls = input.errorClass;
      break;
    default:
      return undefined;
  }
  const limit: Limit = { class: cls, proxy };
  if (resets) limit.resumeAt = isoMs(reset);
  return withModel(limit);
}

/** The event data fields the executor adds to thread.usage_limited. */
export function limitData(limit: Limit): Record<string, unknown> {
  const data: Record<string, unknown> = { usageClass: limit.class };
  if (limit.resumeAt !== undefined) data.resumeAt = limit.resumeAt;
  if (limit.model !== undefined) data.model = limit.model;
  if (limit.proxy) data.proxy = true;
  if (limit.stop) data.stop = limit.stop;
  return data;
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** The stop an event's data carries, as `limitData` and the usage.breaker event write it. */
export function stopIn(data: Record<string, unknown> | undefined): ModelStop | undefined {
  const s = data?.stop as Record<string, unknown> | undefined;
  if (!s || typeof s !== "object" || typeof s.line !== "string" || typeof s.provider !== "string") return undefined;
  return s.why === "credit" || s.why === "key" || s.why === "signed_out" ? { why: s.why, provider: s.provider, line: s.line } : undefined;
}

/** A thread.usage_limited event's limit: what the executor stamped on it, else classified again from its error. */
export function limitOfEvent(event: HubEvent): Limit | undefined {
  if (event.type !== "thread.usage_limited") return undefined;
  const data = (event.data ?? {}) as Record<string, unknown>;
  const cls = data.usageClass;
  const error = data.error as { class?: string; message?: string } | undefined;
  let resetAt = cls === undefined ? str(data.usageLimitResetAt) : str(data.resumeAt);
  if (!resetAt && (cls ?? error?.class) === "rate_limit" && typeof error?.message === "string") {
    const at = parseMs(event.at);
    const reset = at !== undefined ? resetMs(error.message, undefined, at) : undefined;
    if (reset !== undefined) resetAt = isoMs(reset);
  }
  if (cls === "usage_limit" || cls === "rate_limit" || cls === "pool_exhausted") {
    const limit: Limit = { class: cls, proxy: data.proxy === true };
    if (resetAt !== undefined) limit.resumeAt = resetAt;
    if (str(data.model) !== undefined) limit.model = str(data.model);
    const stop = stopIn(data);
    if (stop) limit.stop = stop;
    return limit;
  }
  const errorClass = error?.class === "rate_limit" || error?.class === "pool_exhausted" ? error.class : "usage_limit";
  return classifyLimit({ errorClass, at: event.at, ...(resetAt !== undefined ? { resetAt } : {}) });
}

const CREDITS_GONE_RE =
  /credit balance is too low|out of (?:usage )?credits?\b|insufficient_quota|billing_hard_limit|exceeded your current quota|spend_limit|SpendLimitExceeded|reached its spending limit/i;

export function isCreditsGoneMessage(message: string | null | undefined): boolean {
  return typeof message === "string" && CREDITS_GONE_RE.test(message);
}

export function creditsGone(event: HubEvent): boolean {
  if (event.type !== "thread.failed" && event.type !== "thread.usage_limited") return false;
  const error = (event.data as { error?: { message?: unknown; class?: string } } | undefined)?.error;
  if (typeof error?.message !== "string") return false;
  if (event.type === "thread.failed" && error.class !== "invalid_request" && error.class !== "other") return false;
  return CREDITS_GONE_RE.test(error.message);
}

export function capacityLost(event: HubEvent): boolean {
  if (creditsGone(event)) return true;
  const limit = limitOfEvent(event);
  if (!limit) return false;
  if (limit.class !== "rate_limit") return true;
  return limit.resumeAt !== undefined && Date.parse(limit.resumeAt) - Date.parse(event.at) >= LONG_COOLDOWN_MS;
}

/** What a task or lead record shows while parked. */
export type UsageParked = { class: UsageClass; since: string; resumeAt?: string; checkAt?: string; proxy?: boolean; stop?: ModelStop };

export function parkedOf(event: HubEvent): UsageParked | undefined {
  const limit = limitOfEvent(event);
  if (!limit) return undefined;
  return {
    class: limit.class,
    since: event.at,
    ...(limit.resumeAt !== undefined ? { resumeAt: limit.resumeAt } : {}),
    ...(limit.proxy ? { proxy: true } : {}),
    ...(limit.stop ? { stop: limit.stop } : {}),
  };
}

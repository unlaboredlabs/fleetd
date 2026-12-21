// The PR page's and card's hub calls: pr_get, the desktop PR view's own read, and review_choose, a person's answer
// when the review stopped for them.
import type { HubError, PrGetOutput, ReviewChoice, ReviewChooseOutput } from "../../desktop";
import type { Hub } from "../manage/api";

export type Got<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: HubError };

/** pr_get waits on GitHub on a cold cache. */
const READ_MS = 30_000;
const PR_TTL_MS = 30_000;

const prCache = new WeakMap<Hub, Map<string, { value: Got<PrGetOutput>; at: number }>>();
const prInFlight = new WeakMap<Hub, Map<string, Promise<Got<PrGetOutput>>>>();
const prKey = (repo: string, number: number): string => `${repo}#${String(number)}`;

export const peekPr = (hub: Hub, repo: string, number: number): Got<PrGetOutput> | undefined => {
  const hit = prCache.get(hub)?.get(prKey(repo, number));
  if (hit === undefined || Date.now() - hit.at > PR_TTL_MS) return undefined;
  return hit.value;
};

export const invalidatePr = (hub: Hub, repo: string, number: number): void => {
  prCache.get(hub)?.delete(prKey(repo, number));
};

export const readPr = async (hub: Hub, repo: string, number: number, force = false): Promise<Got<PrGetOutput>> => {
  const k = prKey(repo, number);
  if (!force) {
    const cached = peekPr(hub, repo, number);
    if (cached !== undefined) return cached;
    const pending = prInFlight.get(hub)?.get(k);
    if (pending !== undefined) return pending;
  }
  let inflight = prInFlight.get(hub);
  if (inflight === undefined) {
    inflight = new Map();
    prInFlight.set(hub, inflight);
  }
  const req = hub.call("pr_get", { repo, number }, READ_MS).then((r): Got<PrGetOutput> => {
    inflight!.delete(k);
    const out: Got<PrGetOutput> = r.ok ? { ok: true, value: r.output } : r;
    if (out.ok) {
      let map = prCache.get(hub);
      if (map === undefined) {
        map = new Map();
        prCache.set(hub, map);
      }
      map.set(k, { value: out, at: Date.now() });
    }
    return out;
  });
  inflight.set(k, req);
  return req;
};

/** A person's choice when the review stopped at a limit: the workspace starts it and the PR's record says so. */
export const choose = async (hub: Hub, repo: string, number: number, choice: ReviewChoice, revision?: string): Promise<Got<ReviewChooseOutput>> => {
  const r = await hub.call("review_choose", { repo, number, choice, ...(revision !== undefined ? { revision } : {}) });
  if (r.ok) invalidatePr(hub, repo, number);
  return r.ok ? { ok: true, value: r.output } : r;
};

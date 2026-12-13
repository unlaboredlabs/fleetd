// The PR page's and card's hub calls: pr_get, the desktop PR view's own read, and review_choose, a person's answer
// when the review stopped for them.
import type { HubError, PrGetOutput, ReviewChoice, ReviewChooseOutput } from "../../desktop";
import type { Hub } from "../manage/api";

export type Got<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: HubError };

/** pr_get waits on GitHub on a cold cache. */
const READ_MS = 30_000;

export const readPr = async (hub: Hub, repo: string, number: number): Promise<Got<PrGetOutput>> => {
  const r = await hub.call("pr_get", { repo, number }, READ_MS);
  return r.ok ? { ok: true, value: r.output } : r;
};

/** A person's choice when the review stopped at a limit: the workspace starts it and the PR's record says so. */
export const choose = async (hub: Hub, repo: string, number: number, choice: ReviewChoice, revision?: string): Promise<Got<ReviewChooseOutput>> => {
  const r = await hub.call("review_choose", { repo, number, choice, ...(revision !== undefined ? { revision } : {}) });
  return r.ok ? { ok: true, value: r.output } : r;
};

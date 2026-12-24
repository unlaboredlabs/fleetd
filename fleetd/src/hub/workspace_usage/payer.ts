// Who paid for a run: the account its thread is on (`thread_accounts`), or, for a run from before the thread moved to the
// workspace's key, the person's plan it moved from (its `usage.key_fallback` event, claude_accounts/fallback.ts).
import type { Database } from "bun:sqlite";

/** Who pays: the workspace's own key, a person's plan or key, or not known (a machine's own sign-in). */
export type PaidBy = "key" | "plan" | "";

/** Who pays for a session, from the account its thread runs on (`thread_accounts`): "hub" is the workspace's own key. */
export const paidBy = (usageAccount: string | null | undefined): PaidBy =>
  usageAccount === null || usageAccount === undefined || usageAccount === "" ? "" : /(?:^|:)hub$/u.test(usageAccount) ? "key" : "plan";

export function payerOf(c: Database, machineId: string | null, threadId: string | null, startMs: number): PaidBy {
  if (machineId === null || threadId === null) return "";
  const on = c
    .query<{ account: string }, [string, string]>("SELECT account FROM thread_accounts WHERE machine_id = ?1 AND thread_id = ?2")
    .get(machineId, threadId);
  const paid = paidBy(on?.account);
  if (paid !== "key") return paid;
  // A turn that moved to the key midway starts anew there, so a run that started before the move ran on the plan.
  const moved = c
    .query<{ at: string }, [string, string]>(
      `SELECT json_extract(data, '$.at') AS at FROM events
       WHERE type = 'usage.key_fallback' AND machine_id = ?1 AND json_extract(data, '$.threadId') = ?2 ORDER BY seq DESC LIMIT 1`,
    )
    .get(machineId, threadId);
  return moved && startMs < Date.parse(moved.at) ? "plan" : "key";
}

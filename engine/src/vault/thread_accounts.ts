// The account each thread runs on (`thread_accounts`), by its key: a Claude account's (`hub`, `p_…`) or another
// provider's (`google:hub`, …). A module of its own, so the executor's record of a move to the workspace's key
// (./key_fallback.ts) writes it without importing ./claude_accounts.ts, which reaches back to the executor.
import type { Tx } from "../area.ts";

export async function reserveThreadAccount(tx: Tx, machineId: string, threadId: string, account?: string): Promise<boolean> {
  const key = account ?? "";
  const inserted = await tx`insert into thread_accounts (machine_id, thread_id, account)
    select ${machineId}, ${threadId}, ${key} where not exists (select 1 from threads where machine_id = ${machineId} and thread_id = ${threadId})
    on conflict do nothing returning 1`;
  if (inserted.length) return true;
  const [stored] = await tx<{ account: string }[]>`select account from thread_accounts where machine_id = ${machineId} and thread_id = ${threadId} for update`;
  return (stored?.account ?? "") === key;
}

/** The thread's account by its key. */
export async function setThreadAccountKey(tx: Tx, machineId: string, threadId: string, account: string): Promise<void> {
  await tx`insert into thread_accounts (machine_id, thread_id, account) values (${machineId}, ${threadId}, ${account})
    on conflict (team_id, machine_id, thread_id) do update set account = excluded.account`;
}

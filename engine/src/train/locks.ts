// The train's locks, as rows in `train_locks`. The hub holds an in-process lock where one enqueue of a PR, or one step
// of a repo's train, must not run beside another; here a transaction locks the lock's row and keeps it until it ends,
// so two instances take it in turn and a dead one lets go with its connection.
// One order, so two transactions never wait on each other: a PR's `enqueue:` or a repo's `step:` first, then a Change's
// `gate:`, then the Change's own row (`records.get(…, true)`, `update`).
import type { Tx } from "../area.ts";

/** Locks `name` (`enqueue:<repo>#<n>`, `after`, …) for the rest of the transaction, waiting while another holds it. */
export async function lock(tx: Tx, name: string): Promise<void> {
  if ((await tx`select name from train_locks where name = ${name} for update`).length) return;
  if ((await tx`insert into train_locks (name) values (${name}) on conflict do nothing returning name`).length) return;
  await tx`select name from train_locks where name = ${name} for update`;
}

/** How soon a job that found a lock taken out of order held tries again (src/jobs.ts `retryAtOf`). */
const HELD_RETRY_MS = 1_000;

/**
 * Locks `name` now, or throws an error that tries its job again in a second (`retryAtMs`, src/jobs.ts) while another
 * transaction holds it: for a second Change's `gate:` taken outside the order above, after this transaction may have
 * taken the team's events counter (src/events.ts), which the holder may be waiting for. Never waits, so never deadlocks.
 */
export async function lockNow(tx: Tx, name: string, nowMs: number): Promise<void> {
  await tx`insert into train_locks (name) values (${name}) on conflict do nothing`;
  try {
    await tx`select name from train_locks where name = ${name} for update nowait`;
  } catch (error) {
    if ((error as { errno?: unknown } | null)?.errno !== "55P03") throw error; // lock_not_available
    throw Object.assign(new Error(`${name} is held by another transaction; tried again shortly`), { retryAtMs: nowMs + HELD_RETRY_MS });
  }
}

/** Taking this lease and committing to a merge both run under step:<repo>.
 * A hold or withdrawal in flight blocks that transition, including for a member of a batch. */
export const actionKey = (repo: string, number: number) => `change-action:${repo.toLowerCase()}:${number}`;
export async function stopping(tx: Tx, repo: string, number: number): Promise<boolean> {
  return (await tx`select 1 from leases where name = ${actionKey(repo, number)} and expires_at >= now()`).length > 0;
}

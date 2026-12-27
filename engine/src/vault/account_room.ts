import type { Room, RoomOf } from "fleetd/hub/claude_accounts/setup";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import { BRAKE_STALE_MS, splitLogin, type UsageState } from "fleetd/hub/usage/state";
import type { LoginLimit } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { nowOf, type Tx } from "../db.ts";
import { read } from "../tasks/usage/state.ts";
import { holders } from "./account_stop.ts";

function paused(state: UsageState, key: string, speaks: (machine: string) => boolean, now: number): Room | undefined {
  let until = 0;
  for (const [login, usage] of state.machines) {
    const [machine, account] = splitLogin(login);
    if (account !== key || !speaks(machine)) continue;
    if (usage.breaker?.capacity && state.gate(login, now) !== undefined) {
      if (!usage.breaker.until) return { limited: true };
      until = Math.max(until, parseMs(usage.breaker.until) ?? 0);
    }
    for (const limit of usage.exhausted.values()) {
      if (limit.checkAt !== undefined && limit.checkAt <= now) continue;
      if (limit.until === undefined) return { limited: true };
      until = Math.max(until, limit.until);
    }
  }
  return until > now ? { limited: true, until: isoMs(until) } : undefined;
}

/**
 * The room each account has left, as the machines that hold it report it, and the limit a turn hit on it there: a
 * machine of the team's speaks for an account when the account's row says that machine holds it, and what fleetd's
 * computers report is the service's own reading.
 */
export async function roomReader(tx: Tx): Promise<RoomOf> {
  const [state, rows, heldBy] = await Promise.all([
    read(tx),
    tx<{ machine_id: string; limits: LoginLimit[] }[]>`select machine_id, load -> 'limits' as limits from machine_links where jsonb_typeof(load -> 'limits') = 'array'`,
    holders(tx),
  ]);
  const now = nowOf(tx);
  return (key, _machine, connectedAt) => {
    const latest = new Map<string, LoginLimit>();
    const held = heldBy(key);
    const speaks = (machine: string) => machine === RUNNER_ID || held.includes(machine);
    for (const { machine_id, limits } of rows) for (const limit of speaks(machine_id) ? limits : []) {
      if (limit.account !== key || connectedAt && limit.observedAt && limit.observedAt < connectedAt) continue;
      const previous = latest.get(limit.limitType);
      if (!previous || (limit.observedAt ?? "") >= (previous.observedAt ?? "")) latest.set(limit.limitType, limit);
    }
    const result = paused(state, key, speaks, now) ?? {};
    for (const limit of latest.values()) {
      const reset = limit.resetsAt === undefined ? undefined : parseMs(limit.resetsAt);
      if (reset !== undefined ? reset <= now : limit.observedAt && now - Date.parse(limit.observedAt) > BRAKE_STALE_MS) continue;
      if (limit.status === "rejected") {
        result.limited = true;
        if (reset && (!result.until || result.until < isoMs(reset))) result.until = isoMs(reset);
      }
      if (limit.utilization != null) result.room = Math.max(0, Math.min(result.room ?? 100, 100 - limit.utilization * 100));
    }
    return result.limited || result.room !== undefined ? result : undefined;
  };
}

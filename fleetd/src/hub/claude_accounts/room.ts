import type { LoginLimit } from "../../shared/node_link.ts";
import { parseMs } from "../store/time.ts";
import { BRAKE_STALE_MS } from "../usage/state.ts";
import type { HubDb } from "../store/db.ts";
import type { Room, RoomOf } from "./setup.ts";

const readers = new WeakMap<HubDb, RoomOf>();

export const setRoomReader = (db: HubDb, read: RoomOf): void => void readers.set(db, read);
export const roomReader = (db: HubDb): RoomOf | undefined => readers.get(db);

export function windowsRoom(limits: LoginLimit[], key: string, nowMs: number, connectedAt?: string): Room | undefined {
  let room: number | undefined;
  let until: number | undefined;
  const latest = new Map<string, LoginLimit>();
  for (const limit of limits) {
    if (limit.account !== key) continue;
    if (connectedAt && limit.observedAt && limit.observedAt < connectedAt) continue;
    const previous = latest.get(limit.limitType);
    if (!previous || (limit.observedAt ?? "") >= (previous.observedAt ?? "")) latest.set(limit.limitType, limit);
  }
  for (const limit of latest.values()) {
    const resets = limit.resetsAt === undefined ? undefined : parseMs(limit.resetsAt);
    if (resets !== undefined && resets <= nowMs) continue;
    if (resets === undefined && limit.observedAt && nowMs - Date.parse(limit.observedAt) > BRAKE_STALE_MS) continue;
    if (limit.status === "rejected") until = Math.max(until ?? 0, resets ?? 0);
    if (limit.utilization === undefined || limit.utilization === null) continue;
    const left = Math.max(0, Math.min(100, 100 - limit.utilization * 100));
    room = room === undefined ? left : Math.min(room, left);
  }
  if (room === undefined && until === undefined) return undefined;
  return {
    ...(room !== undefined ? { room } : {}),
    ...(until !== undefined ? { limited: true, ...(until > 0 ? { until: new Date(until).toISOString() } : {}) } : {}),
  };
}

// App presence (the hub's metrics/presence.ts): once a minute, while presence is on, the desktop app says whether a
// window is focused, which project is on screen and whether there was input in the last minute. A human key's
// minute with all three becomes one `app.presence` event over the minute before it, on the service's clock.
//
// The hub keeps where each key's last interval ended in memory; here it is a row per key, read and written in the
// frame's transaction (the row is the lock, so two instances can't record one minute twice). A row older than the
// window says nothing any more: it expires, and the next frame of the team sweeps it.
//
// Any focused minute with input of a person's key, project or none, is also when they last used the workspace
// (src/plugs/frame.ts `personUsed`).
import type { ProjectRef } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { allows, append, type Caller, type Tx } from "../area.ts";
import { seen } from "../hidden.ts";
import { personUsed } from "../plugs/frame.ts";

/** What one frame covers: the minute before it. */
export const WINDOW_MS = 60_000;
/** A key's next interval must add at least this much, so a key records at most about one a minute. */
export const MIN_MS = 50_000;

/**
 * One `presence` frame. Only a human key's focused minute with input, on a project the team has on that machine
 * and the key may read (and whoever is looking may see), is recorded; the frame is never answered. Whether it was recorded.
 */
export async function record(tx: Tx, caller: Caller, focused: boolean, input: boolean, project: ProjectRef | undefined, now: number): Promise<boolean> {
  if (!focused || !input || caller.kind !== "human") return false;
  // The workspace in use by its person, whichever screen is on, at most once a minute.
  if (caller.person) await personUsed(tx, caller.person.personId, now, MIN_MS);
  if (!project || !allows(caller, "read", project.machineId)) return false;
  const known = await tx`select 1 from projects where machine_id = ${project.machineId} and project_id = ${project.projectId} and ${seen(tx, project.machineId, project.projectId)}`;
  if (known.length === 0) return false;
  await tx`delete from app_presence where last_ms < ${now - WINDOW_MS} and key_id <> ${caller.keyId}`;
  // The key's row exists before it is locked, so a first frame taken by two instances at once counts once.
  await tx`insert into app_presence (key_id, last_ms) values (${caller.keyId}, 0) on conflict (team_id, key_id) do nothing`;
  const [row] = await tx<{ last_ms: string }[]>`select last_ms from app_presence where key_id = ${caller.keyId} for update`;
  const from = Math.max(Number(row?.last_ms ?? 0), now - WINDOW_MS);
  if (now - from < MIN_MS) return false;
  await tx`update app_presence set last_ms = ${now} where key_id = ${caller.keyId}`;
  const data: Record<string, unknown> = { fromMs: from, toMs: now };
  const by = caller.name;
  if (by.length >= 1 && by.length <= 200 && !/[\r\n]/.test(by)) data.by = by;
  await append(tx, { now: () => now }, { at: isoMs(now), type: "app.presence", machineId: project.machineId, projectId: project.projectId, summary: "app in use", data } as never);
  return true;
}

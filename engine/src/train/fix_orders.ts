// What the watch's parts share (./watch.ts, ./scheduled.ts): one pass of a repo's watch, and the fix orders it opens
// for the project's lead through the orders area's `intake` (the hub's `host.openOrder`), which opens an order once
// per request and wakes the lead with it, in the caller's transaction.
import type { ProjectRef } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { short } from "fleetd/hub/train/rules";
import type { Clock } from "fleetd/shared/clock";
import type { Service, Tx } from "../area.ts";
import { closeOrder, intake, workstreamGet } from "../orders/workstreams.ts";
import { orderMotion } from "../tasks/tasks.ts";
import type { TrainDeps } from "./changes.ts";
import { fixOrder, passedChecks, putFixOrder } from "./main_ci.ts";
import { wake } from "./wake.ts";
import type { AfterDeps } from "./watched.ts";

/** Who the train's orders are by (the hub's train/service.ts TRAIN_BY, not in the package). */
export const TRAIN_BY = "hub:train";

/** A short write of the pass: in the team's transaction under the repo's watch lock, while the lease is the pass's. */
export type Write = <T>(work: (tx: Tx) => Promise<T>) => Promise<T>;

/** One pass of a repo's watch: what its parts are given. */
export type Pass = {
  readonly service: Service;
  readonly team: string;
  readonly repo: string;
  /** The project the repo's train belongs to. */
  readonly projectRef: ProjectRef;
  readonly deps: TrainDeps;
  readonly after: AfterDeps;
  readonly write: Write;
};

/** Opens the train's order for the project's lead, once per `requestId`: its id. */
export async function openOrder(tx: Tx, clock: Clock, projectRef: ProjectRef, text: string, requestId: string): Promise<string> {
  return (await intake(tx, clock, { projectRef, text, clientRequestId: requestId, channel: "train", by: TRAIN_BY })).workstreamId;
}

export async function attachFailures(p: Pass, tx: Tx, sha: string, jobs: string[], now: number, commitMs = now): Promise<string[]> {
  const { repo, deps, service } = p;
  const attached = await tx<{ check_name: string; workstream_id: string }[]>`
    select check_name, workstream_id from train_fix_orders where repo = ${repo} and sha = ${sha}`;
  const existing = new Map(attached.map(row => [row.check_name, row.workstream_id]));
  const groups = new Map<string, { projectRef: ProjectRef; checks: string[] }>();
  const unowned: string[] = [];
  for (const job of new Set(jobs)) {
    const id = existing.get(job) ?? (await fixOrder(tx, repo, job))?.order;
    if (id && !groups.has(id)) {
      const order = await deps.host.workstream(tx, id);
      if (order?.open) groups.set(id, { projectRef: order.projectRef, checks: [] });
    }
    if (existing.has(job)) continue;
    const group = id && groups.get(id);
    if (group) group.checks.push(job);
    else unowned.push(job);
  }
  for (const [workstreamId, { projectRef, checks }] of groups) {
    if (groups.size === 1) checks.push(...unowned);
    for (const check of checks) await putFixOrder(tx, repo, check, sha, workstreamId, now, commitMs);
    if (!checks.length || attached.some(row => row.workstream_id === workstreamId)) continue;
    const [motion] = await orderMotion(tx, projectRef, [workstreamId], isoMs(now));
    if (motion?.busy) continue;
    const line = `${checks.join(", ")} failed again on ${repo}@${short(sha)}. Nothing is running in ${workstreamId}. Resume the fix there if still needed.`;
    await wake(tx, service.clock, projectRef, line, { workstreamId });
  }
  return groups.size === 1 ? [] : unowned;
}

/**
 * Closes idle open train-fix orders whose failed checks have since passed on a newer commit on `base`, or wakes the
 * lead once when an order is busy (or cannot close, e.g. incident or PRs still on the train).
 */
export async function healFixOrders(p: Pass, tx: Tx, base: string): Promise<void> {
  const { repo, service } = p;
  const passed = await passedChecks(tx, repo);
  if (Object.keys(passed).length === 0) return;
  const rows = await tx<{ workstream_id: string; check_name: string; sha: string; commit_ms: string; healed_at_ms: string | null; machine_id: string; project_id: string }[]>`
    select f.workstream_id, f.check_name, f.sha, coalesce(f.commit_ms, f.at_ms) as commit_ms, f.healed_at_ms, w.machine_id, w.project_id
    from train_fix_orders f
    join workstreams w on 'W' || w.n = f.workstream_id
    where f.repo = ${repo}
      and w.state = 'open'
      and w.client_request_id like 'train-fix:%'`;
  if (rows.length === 0) return;
  const byOrder = new Map<string, { projectRef: ProjectRef; checks: Set<string>; shas: Set<string>; latestMs: number; notified: boolean }>();
  for (const r of rows) {
    let entry = byOrder.get(r.workstream_id);
    if (!entry) {
      entry = { projectRef: { machineId: r.machine_id, projectId: r.project_id }, checks: new Set(), shas: new Set(), latestMs: 0, notified: true };
      byOrder.set(r.workstream_id, entry);
    }
    entry.checks.add(r.check_name);
    entry.shas.add(r.sha);
    const at = Number(r.commit_ms);
    if (at > entry.latestMs) entry.latestMs = at;
    if (r.healed_at_ms === null) entry.notified = false;
  }
  const now = service.clock.now();
  for (const [workstreamId, info] of byOrder) {
    const passing = new Map<string, string>();
    let allPassed = true;
    for (const check of info.checks) {
      const hit = passed[check];
      if (!hit || info.shas.has(hit.sha) || hit.atMs <= info.latestMs) {
        allPassed = false;
        break;
      }
      passing.set(check, hit.sha);
    }
    if (!allPassed) continue;
    const names = [...passing.keys()].map((c) => `\`${c}\``).join(", ");
    const shas = [...new Set(passing.values())].map((s) => short(s)).join(", ");
    const reason = `${names} passed on ${base} at newer commit ${shas}.`;
    const w = await workstreamGet(tx, workstreamId, true);
    if (!w || w.state !== "open") continue;
    const [motion] = await orderMotion(tx, info.projectRef, [workstreamId], isoMs(now));
    if (!motion?.busy && w.brief?.incident === undefined) {
      await tx`savepoint heal_fix_order`;
      try {
        await closeOrder(tx, service.clock, info.projectRef, workstreamId, reason, TRAIN_BY);
        await tx`release savepoint heal_fix_order`;
        console.info(`train: ${names} passed on ${base} (${repo}@${shas}); closed idle fix order ${workstreamId}`);
        continue;
      } catch (error) {
        await tx`rollback to savepoint heal_fix_order`;
        console.warn(`train: fix order ${workstreamId} not closed after ${names} passed on ${base}: ${(error as Error).message}`);
      }
    }
    if (info.notified) continue;
    await tx`update train_fix_orders set healed_at_ms = ${now} where repo = ${repo} and workstream_id = ${workstreamId} and healed_at_ms is null`;
    const line = `${names} passed on ${base} at newer commit ${shas}. ${workstreamId} is still open; close it if no longer needed.`;
    await wake(tx, service.clock, info.projectRef, line, { workstreamId });
    console.info(`train: ${names} passed on ${base} (${repo}@${shas}); notified lead about open fix order ${workstreamId}`);
  }
}

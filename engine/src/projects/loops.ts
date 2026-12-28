// The `projects` loop (the hub's hub/projects/lifecycle.ts `start` and order_env.ts): clones a restart cut off fail
// (./clones.ts, a job per clone), and a closed order's variables go from its node (`order_env_drop`) and its rows.
//
// The hub runs one pass after each batch of events and on every sweep, one pass at a time, from memory. Here a pass
// runs when the team has new events, on whichever instance hears them first: the lease `projects:order-env` keeps it
// to one at a time across instances, and a notice that comes during a pass makes one more after it. The same pass
// finishes the erases a node's lost answer left (./erase.ts `finishPending`), which the hub's erase loop does at
// each `project.removed`: each in a transaction of its own, never in the check's, and one another transaction erases
// is left to it. The check that takes the lease holds its connection a moment, and waits on a lock no longer than
// CHECK_LOCK_WAIT: the next event's pass looks again.
import { CAP_ORDER_ENV } from "fleetd/shared/node_link";
import { acquireLease, failure, perInstance, releaseLease, type Service } from "../area.ts";
import { type Ctx, inTx, linkOf, nodeCall, READ_TIMEOUT_MS } from "./discover.ts";
import { finishPending } from "./erase.ts";
import { resumeDeletes } from "./remove.ts";
import type { Seams } from "./seams.ts";

const LEASE = "projects:order-env";
/** A pass waits on machines; one whose instance died frees the team after this. */
const LEASE_SECONDS = 120;
const ORDER_ID = /^W[1-9][0-9]*$/;
/** How long the check waits on a row lock (another instance's check on the lease) before the pass gives up. */
const CHECK_LOCK_WAIT = "5s";

/** Teams with a pass running on this instance, and those asked for another meanwhile. */
const passes = perInstance(() => ({ running: new Set<string>(), again: new Set<string>() }));

/**
 * Has each closed or gone order's node forget its variables, and drops their rows once it has. An order whose node is
 * offline or too old keeps its rows until a later pass. How many orders were dropped.
 */
export async function dropClosed(c: Ctx): Promise<number> {
  const held = await inTx(c, (tx) =>
    tx<{ machine_id: string; project_id: string; workstream_id: string; open: boolean }[]>`
      select distinct e.machine_id, e.project_id, e.workstream_id,
        exists (select 1 from workstreams w where 'W' || w.n = e.workstream_id and w.state = 'open') as open
      from order_env e order by e.workstream_id`,
  );
  let dropped = 0;
  for (const row of held) {
    // Held under its own project, or under the checkout of a repo its tasks work in: open while the order is.
    if (row.open) continue;
    const m = row.machine_id;
    const forget = () => inTx(c, (tx) => tx`delete from order_env where machine_id = ${m} and project_id = ${row.project_id} and workstream_id = ${row.workstream_id}`);
    if (!(await linkOf(c, m)).can(CAP_ORDER_ENV)) continue;
    if (!ORDER_ID.test(row.workstream_id)) {
      await forget();
      continue;
    }
    try {
      await nodeCall(c, m, "project", { op: "order_env_drop", projectId: row.project_id, orderId: row.workstream_id }, READ_TIMEOUT_MS);
      await forget();
      console.info(`the closed order's variables are gone: ${row.workstream_id} on ${m}`);
      dropped++;
    } catch (e) {
      console.warn(`the closed order's variables not dropped yet: ${row.workstream_id} on ${m}: ${failure(e)}`);
    }
  }
  return dropped;
}

/** One pass for the team, unless one runs here already (then one more after it) or on another instance. */
export async function pass(service: Service, seams: Seams, team: string): Promise<void> {
  const { running, again } = passes(service);
  if (running.has(team)) {
    again.add(team);
    return;
  }
  running.add(team);
  const c: Ctx = { service, team, seams, clock: service.clock };
  try {
    do {
      again.delete(team);
      await finishPending((work) => inTx(c, work), seams.erasing).catch((error) => console.warn(`projects: a bot's delete not finished: ${failure(error)}`));
      // A delete marked with no job to finish it (from before deletes answered at once) gets one.
      await inTx(c, resumeDeletes).catch((error) => console.warn(`projects: unfinished bot deletes not picked up: ${failure(error)}`));
      const due = await inTx(c, async (tx) => {
        await tx`select set_config('lock_timeout', ${CHECK_LOCK_WAIT}, true)`;
        const rows = await tx`select 1 from order_env limit 1`;
        return rows.length > 0 && (await acquireLease(tx, LEASE, service.instance.id, LEASE_SECONDS));
      });
      if (!due) continue;
      try {
        await dropClosed(c);
      } finally {
        await inTx(c, (tx) => releaseLease(tx, LEASE, service.instance.id));
      }
    } while (again.has(team));
  } catch (error) {
    console.warn(`projects: closed orders' variables not checked: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    running.delete(team);
  }
}

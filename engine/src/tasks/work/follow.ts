// What the hub's bind loop waits for (hub/work/bind.ts `run`): a machine's node connecting. Here the follower of the
// team's `machine.online`, `machine.linked` and `project.added` events, as a row any instance reads (`work_follow`):
// for each such event the machine's projects are bound again (./bind.ts) and the scans of the repos they land on are
// queued (./landings.ts), so a repo skipped while its machine was away is read again once the machine is back, not at
// the next pass. Both are due LINK_SETTLE_SECONDS after: the hub waits as long for a node that just connected to be
// reachable (bind.ts LINK_WAIT_MS), and a node that just linked is busy with what it missed first.
//
// What wakes it: an instance's `events` hook, for a team with new events. In one short transaction it takes the
// follower's row lock, reads the events past its cursor, queues what they ask for and moves the cursor past them, so
// each is acted on once whichever instance looks, and two instances looking at once take turns. A notice lost is
// covered by the team's pass every minute, which binds every machine and reads every repo all the same.
//
// The row is made at the team's first such event, at the log's head, and starts the team's pass (the hub's first scan
// a minute after its start): what came before is covered by that pass, and is never acted on as news, an import's
// history among it (`since_ms`: an event written before the follower began is passed over).
import { failure, type Service, type Tx } from "../../area.ts";
import { follower } from "../../follower.ts";
import { queueBind, startPass } from "./landings.ts";
import * as store from "./store.ts";
import { forAll } from "../../seeing.ts";

const FOLLOWED = ["machine.online", "machine.linked", "project.added"];
/** Events one look takes; a look that takes this many looks again. */
const BATCH = 200;
/** How long after a machine is back its projects are bound and its repos read. */
export const LINK_SETTLE_SECONDS = 30;

/** The `events` hook, which acts on the team's events past the follower's cursor, and the look it makes. Never rejects. */
export const { wake, check } = follower(FOLLOWED, forAll("every bot's events are followed in one pass", look), (error) => console.error(`work: following the events failed: ${failure(error)}`));

/** One batch of the events past the cursor acted on; true when there may be more. */
async function look(service: Service, team: string): Promise<boolean> {
  const types = FOLLOWED.join(",");
  return await service.db.transaction(team, async (tx) => {
    const [row] = await tx<{ cursor: string; since_ms: string }[]>`select cursor, since_ms from work_follow for update`;
    if (!row) {
      // None yet: a team that has had none of these events has nothing to bind or read.
      const [any] = await tx`select 1 from events where type = any (string_to_array(${types}, ',')) limit 1`;
      if (!any) return false;
      const [made] = await tx`
        insert into work_follow (cursor, since_ms) select coalesce(max(seq), 0), ${service.clock.now()} from events
        on conflict do nothing returning cursor`;
      if (made) await startPass(tx);
      return false;
    }
    const events = await tx<{ seq: string; created_ms: string; machine_id: string | null }[]>`
      select seq, created_ms, machine_id from events
      where seq > ${row.cursor} and type = any (string_to_array(${types}, ',')) order by seq limit ${BATCH}`;
    const last = events[events.length - 1];
    if (!last) return false;
    const machines = new Set(events.flatMap((e) => (e.machine_id !== null && Number(e.created_ms) >= Number(row.since_ms) ? [e.machine_id] : [])));
    for (const machineId of machines) await machineBack(tx, machineId);
    if (machines.size > 0) await startPass(tx);
    await tx`update work_follow set cursor = ${last.seq}`;
    return events.length === BATCH;
  });
}

/** The machine's projects bound again and the scans of its repos queued, once its link has settled. */
async function machineBack(tx: Tx, machineId: string): Promise<void> {
  await queueBind(tx, machineId, LINK_SETTLE_SECONDS);
  for (const scope of await store.scopesOn(tx, machineId)) await store.queueScan(tx, scope, LINK_SETTLE_SECONDS);
}

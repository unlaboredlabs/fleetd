// Machines down (the hub's hub/outage): a machine offline for DOWN_AFTER_MS is logged as `machine.down` with loud
// attention, so the team's admins get one push and the apps one notification (push and the apps read the event as
// they read the hub's); once it links again, `machine.back` tells them, once.
//
// What it is on the hub, and what it is here:
// - The event log is the hub's only state, and it is here too: a machine is paged while its newest machine.down is
//   newer than its last link (machine.online or machine.degraded), so a restart, or another instance, neither pages
//   twice nor forgets the outage.
// - A timer every 30 s in the hub's one process, which runs one look at a time. Here the look is the job `OUTAGE`, a
//   chain per team (../sweep/every.ts), while the team has a machine. Its run takes the chain's lease first, in its
//   own transaction, which holds the lease's row until it commits: a second run of the team waits for it and then
//   reads the events it wrote, so the same outage is never told twice. A run walks the team's machines in pages, and a
//   machine whose look fails is logged and passed over.
//
// Not here: an update of the machine's node, which the hub's look leaves to its node's restart (the update area is
// left out of the service), so nothing explains an outage. A machine counts once it has linked to this service (its
// row in `machine_links`): one an import brought, which never joined here, waits to join, and isn't down.
import type { Machine } from "fleetd/contracts";
import { backSummary, DOWN_AFTER_MS, downSummary, SWEEP_EVERY_MS } from "fleetd/hub/outage/rules";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { append, failure, type JobHandler, type Tx } from "../../area.ts";
import * as every from "../sweep/every.ts";

export const OUTAGE = "tasks.outage";
/** How often the team is looked at (the hub's SWEEP_EVERY_MS). */
const EVERY_SECONDS = SWEEP_EVERY_MS / 1000;
/** Machines a run looks at; a full page adds the next run at once. */
const PAGE = 50;

/** The newest of a machine's outage events: seqs (0 when none), and when it last linked. */
type Marks = { linked: number; down: number; back: number; linkedMs?: number };

const MARK_TYPES = ["machine.online", "machine.degraded", "machine.down", "machine.back"] as const;

/**
 * Reads the newest of each outage event type for all `machineIds` in one bounded statement (`order by seq desc limit 1`
 * per machine/type). The explicit `type in (...)` predicate matches the partial `events_machine_outages` index so
 * Postgres uses an Index Only Scan per `(machine_id, type)`.
 */
async function marksMany(tx: Tx, machineIds: readonly string[]): Promise<Map<string, Marks>> {
  const out = new Map<string, Marks>();
  if (machineIds.length === 0) return out;
  const rows = await tx<{ machine_id: string; type: string; seq: string; at: string }[]>`
    select m.machine_id, t.type, e.seq, e.created_ms as at
    from unnest(${tx.array([...machineIds], "text")}) as m(machine_id)
    cross join unnest(${tx.array([...MARK_TYPES], "text")}) as t(type)
    cross join lateral (
      select seq, created_ms from events
      where machine_id = m.machine_id and type = t.type
        and type in ('machine.online', 'machine.degraded', 'machine.offline', 'machine.down', 'machine.back')
      order by seq desc limit 1
    ) e`;
  const byMachine = new Map<string, Map<string, { seq: number; at: number }>>();
  for (const row of rows) {
    let by = byMachine.get(row.machine_id);
    if (!by) byMachine.set(row.machine_id, (by = new Map()));
    by.set(row.type, { seq: Number(row.seq), at: Number(row.at) });
  }
  for (const id of machineIds) {
    const by = byMachine.get(id);
    const seq = (k: string) => by?.get(k)?.seq ?? 0;
    const online = by?.get("machine.online")?.at;
    const degraded = by?.get("machine.degraded")?.at;
    const linkedMs = online === undefined ? degraded : degraded === undefined ? online : Math.max(online, degraded);
    out.set(id, {
      linked: Math.max(seq("machine.online"), seq("machine.degraded")),
      down: seq("machine.down"),
      back: seq("machine.back"),
      ...(linkedMs === undefined ? {} : { linkedMs }),
    });
  }
  return out;
}

/**
 * When the outage that `before` (a seq) falls in began: the machine's first machine.offline after its newest link
 * before then. Later ones don't move it.
 */
async function outageFrom(tx: Tx, machine: string, before: number): Promise<number | undefined> {
  const [row] = await tx<{ at: string | null }[]>`
    with last_link as (
      select greatest(
        coalesce((select seq from events where machine_id = ${machine} and type = 'machine.online' and seq < ${before} order by seq desc limit 1), 0),
        coalesce((select seq from events where machine_id = ${machine} and type = 'machine.degraded' and seq < ${before} order by seq desc limit 1), 0)
      ) as seq
    )
    select created_ms as at from events
    where machine_id = ${machine} and type = 'machine.offline' and seq > (select seq from last_link)
    order by seq asc limit 1`;
  return row?.at == null ? undefined : Number(row.at);
}

function tell(tx: Tx, clock: Clock, type: "machine.down" | "machine.back", m: Machine, summary: string, offlineMs: number): Promise<void> {
  return append(tx, clock, { at: isoMs(clock.now()), type, machineId: m.machineId, summary, data: { offlineMs }, attention: "loud" });
}

/** One machine's look: pages it when it is down past DOWN_AFTER_MS, and says it is back once it was paged. */
async function look(tx: Tx, clock: Clock, m: Machine, k: Marks): Promise<void> {
  const now = clock.now();
  const paged = k.down > k.linked;
  if (m.status === "offline") {
    if (paged) return;
    const since = (await outageFrom(tx, m.machineId, Number.MAX_SAFE_INTEGER)) ?? parseMs(m.lastSeenAt) ?? now;
    const away = now - since;
    if (away < DOWN_AFTER_MS) return;
    await tell(tx, clock, "machine.down", m, downSummary(m.name, away), away);
    console.warn(`outage: machine down, admins paged machine_id=${m.machineId} away_ms=${away}`);
  } else if (k.down > k.back && k.linked > k.down) {
    const from = await outageFrom(tx, m.machineId, k.down);
    const away = k.linkedMs !== undefined && from !== undefined ? Math.max(0, k.linkedMs - from) : 0;
    await tell(tx, clock, "machine.back", m, backSummary(m.name, away), away);
    console.info(`outage: machine back machine_id=${m.machineId}`);
  }
}

/** `OUTAGE`: one page of the team's machines looked at, then the chain's next run. */
export const outageJob: JobHandler = async ({ tx, clock }, job) => {
  if (!(await every.holds(tx, OUTAGE, job))) return;
  const after = (job.data as every.Step).after ?? "";
  const machines = await tx<{ data: Machine }[]>`
    select m.data from machines m where m.machine_id > ${after}
      and exists (select 1 from machine_links l where l.machine_id = m.machine_id)
    order by m.machine_id limit ${PAGE}`;
  const allMarks = await marksMany(tx, machines.map((m) => m.data.machineId));
  for (const { data } of machines) {
    const k = allMarks.get(data.machineId) ?? { linked: 0, down: 0, back: 0 };
    const paged = k.down > k.linked;
    const needsLook = data.status === "offline" ? !paged : k.down > k.back && k.linked > k.down;
    if (!needsLook) continue;
    await tx`savepoint outage_look`;
    try {
      await look(tx, clock, data, k);
      await tx`release savepoint outage_look`;
    } catch (error) {
      await tx`rollback to savepoint outage_look`;
      console.error(`outage: machine ${data.machineId} not looked at: ${failure(error)}`);
    }
  }
  const last = machines.at(-1)?.data.machineId;
  if (machines.length === PAGE && last !== undefined) await every.next(tx, OUTAGE, job, 0, { after: last });
  else if (machines.length > 0 || (await every.hasMachine(tx))) await every.next(tx, OUTAGE, job, EVERY_SECONDS, {});
  else await every.end(tx, OUTAGE, job);
};

export const OUTAGE_LOOP: every.Loop = { kind: OUTAGE, needed: every.hasMachine };

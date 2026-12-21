// Machines down: a machine offline for DOWN_AFTER_MS that nothing explains is
// logged as `machine.down` with `attention`, so the hub's admins get one push (hub/push: an event about no project is
// theirs) and the app one notification; once it links again, `machine.back` tells them, once. The event log is the
// only state: a machine is paged while its newest machine.down is newer than its last link (machine.online or
// machine.degraded), so a hub restart mid-outage neither pages twice nor forgets the outage.
//
// Nothing explains an outage except an update whose node part has no result yet (its node restarts), looked at
// again each sweep. A removed machine has no row, so it never pages. The agents' Mac gets an earlier login hint and a silent recovery.
import type { Machine } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs, parseMs } from "../store/time.ts";
import { updates } from "../update/tools.ts";
import { backSummary, DOWN_AFTER_MS, downSummary, MAC_DOWN_AFTER_MS, macLoginSummary, SWEEP_EVERY_MS } from "./rules.ts";

export { DOWN_AFTER_MS, SWEEP_EVERY_MS } from "./rules.ts";

/** The newest of a machine's outage events: seqs (0 when none), and when it last linked. */
type Marks = { linked: number; down: number; back: number; linkedMs?: number };

type OutageCache = {
  lastSeq: number;
  byMachine: Map<string, Marks>;
};

const EMPTY_MARKS: Marks = { linked: 0, down: 0, back: 0 };
const caches = new WeakMap<Hub, OutageCache>();

const OUTAGE_TYPES_SQL = "('machine.online', 'machine.degraded', 'machine.down', 'machine.back')";

function applyMarkRow(byMachine: Map<string, Marks>, r: { machine_id: string; type: string; seq: number; at: number }): void {
  let m = byMachine.get(r.machine_id);
  if (!m) {
    m = { linked: 0, down: 0, back: 0 };
    byMachine.set(r.machine_id, m);
  }
  if (r.type === "machine.online" || r.type === "machine.degraded") {
    if (r.seq > m.linked) {
      m.linked = r.seq;
      m.linkedMs = r.at;
    }
  } else if (r.type === "machine.down") {
    if (r.seq > m.down) m.down = r.seq;
  } else if (r.type === "machine.back") {
    if (r.seq > m.back) m.back = r.seq;
  }
}

/**
 * Keeps per-machine latest outage marks incrementally in memory, advancing only over events newer than `lastSeq`.
 * Rebuilds in one grouped query on cold start or if the event log was reset (`maxSeq < lastSeq`).
 */
function allMarks(hub: Hub): Map<string, Marks> {
  const maxSeq = hub.db.conn.query<{ seq: number | null }, []>("SELECT MAX(seq) AS seq FROM events").get()?.seq ?? 0;
  let cache = caches.get(hub);
  if (cache && maxSeq === cache.lastSeq) return cache.byMachine;
  if (!cache || maxSeq < cache.lastSeq) {
    const byMachine = new Map<string, Marks>();
    for (const r of hub.db.all<{ machine_id: string; type: string; seq: number; at: number }>(
      `SELECT machine_id, type, MAX(seq) AS seq, created_ms AS at FROM events
       WHERE type IN ${OUTAGE_TYPES_SQL} AND machine_id IS NOT NULL
       GROUP BY machine_id, type`,
    )) {
      applyMarkRow(byMachine, r);
    }
    cache = { lastSeq: maxSeq, byMachine };
    caches.set(hub, cache);
    return byMachine;
  }
  for (const r of hub.db.all<{ machine_id: string; type: string; seq: number; at: number }>(
    `SELECT machine_id, type, MAX(seq) AS seq, created_ms AS at FROM events
     WHERE type IN ${OUTAGE_TYPES_SQL} AND seq > ? AND machine_id IS NOT NULL
     GROUP BY machine_id, type`,
    [cache.lastSeq],
  )) {
    applyMarkRow(cache.byMachine, r);
  }
  cache.lastSeq = maxSeq;
  return cache.byMachine;
}

/**
 * When the outage that `before` (a seq) falls in began: the machine's first machine.offline after its newest link
 * before then. Later ones (a hub restart's, say) don't move it.
 */
function outageFrom(hub: Hub, machine: string, before: number): number | undefined {
  const lastLink =
    hub.db.conn
      .query<{ seq: number | null }, [string, number]>(
        `SELECT MAX(seq) AS seq FROM (
           SELECT seq FROM (SELECT seq FROM events WHERE type = 'machine.online' AND +machine_id = ?1 AND seq < ?2 ORDER BY seq DESC LIMIT 1)
           UNION ALL
           SELECT seq FROM (SELECT seq FROM events WHERE type = 'machine.degraded' AND +machine_id = ?1 AND seq < ?2 ORDER BY seq DESC LIMIT 1)
         )`,
      )
      .get(machine, before)?.seq ?? 0;
  return (
    hub.db.conn
      .query<{ at: number | null }, [string, number]>(
        `SELECT MIN(created_ms) AS at FROM events WHERE type = 'machine.offline' AND +machine_id = ?1 AND seq > ?2`,
      )
      .get(machine, lastLink)?.at ?? undefined
  );
}

/** Whether something explains the machine being away, so it needs nobody. */
function explained(hub: Hub, m: Machine): boolean {
  return updates(hub).updating(m.machineId);
}

function append(hub: Hub, type: "machine.down" | "machine.back", m: Machine, now: number, summary: string, offlineMs: number): void {
  const quiet = m.agentsMac && type === "machine.back";
  events(hub).append({ at: isoMs(now), type, machineId: m.machineId, summary, data: { offlineMs }, ...(quiet ? {} : { attention: "loud" }) });
}

/** One look at every machine: pages each one down past DOWN_AFTER_MS, and says each paged one is back. */
export function sweep(hub: Hub): void {
  const now = hub.clock.now();
  const machines = store(hub).machinesList();
  if (machines.length === 0) return;
  const byMachine = allMarks(hub);
  for (const m of machines) {
    const k = byMachine.get(m.machineId) ?? EMPTY_MARKS;
    const paged = k.down > k.linked;
    if (m.status === "offline") {
      if (paged) continue;
      const since = outageFrom(hub, m.machineId, Number.MAX_SAFE_INTEGER) ?? parseMs(m.lastSeenAt) ?? now;
      const away = now - since;
      if (away < (m.agentsMac ? MAC_DOWN_AFTER_MS : DOWN_AFTER_MS) || explained(hub, m)) continue;
      append(hub, "machine.down", m, now, m.agentsMac ? macLoginSummary(m.name) : downSummary(m.name, away), away);
      console.warn(`outage: machine down, admins paged machine_id=${m.machineId} away_ms=${away}`);
    } else if (k.down > k.back && k.linked > k.down) {
      const from = outageFrom(hub, m.machineId, k.down);
      const away = k.linkedMs !== undefined && from !== undefined ? Math.max(0, k.linkedMs - from) : 0;
      append(hub, "machine.back", m, now, backSummary(m.name, away), away);
      console.info(`outage: machine back machine_id=${m.machineId}`);
    }
  }
}

/** Looks every 30 s until the hub stops. */
export function run(hub: Hub): void {
  const signal = hub.shutdown.signal;
  const timer = setInterval(() => {
    try {
      sweep(hub);
    } catch (error) {
      console.error("outage: machines not swept:", error);
    }
  }, SWEEP_EVERY_MS);
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}

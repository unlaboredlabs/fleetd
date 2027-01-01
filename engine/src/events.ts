// The one connection an instance keeps to Postgres itself rather than the pooler: LISTEN lives on a session, which
// a transaction pooler doesn't give. A notice only wakes: it names a team and an event's number, and the rows are
// read under that team. Notices get lost (a failover, the daily reopen, a full queue), so whoever waits also
// re-reads on a slow timer, and right after every (re)connect.
import { SQL } from "bun";
import type { Clock } from "fleetd/shared/clock";
import { type NewEvent, trim } from "fleetd/hub/store/new_event";
import { MANAGED_STEP } from "fleetd/shared/sessions";
import type { Tx } from "./db.ts";
import { everyInstance } from "./train/planned.ts";
import { missing } from "./event_bots.ts";

/** A hub event before the log numbers it; also what a row's `data` holds. */
export type { NewEvent };

export const MANAGED_FAILURE = "tasks.managed_failure";

/**
 * A hub event as a row, written in the transaction of the change it tells: the two commit together or not at all,
 * where the hub appends after its commit and logs an append that fails. The row is trimmed as the hub's log trims
 * it (`trim`): a summary of at most 200 UTF-16 units, and `{"truncated": true}` for a `data` over 2 KB of JSON.
 * One about a bot names it (./event_bots.ts): which app gets it goes by that.
 */
export async function append(tx: Tx, clock: Clock, event: NewEvent): Promise<void> {
  // Any host can follow a thread failure. Older followers treat an unknown class as fatal.
  // Keep just the event readable until they leave. The run and its summary keep their class.
  if (event.type === "thread.failed") {
    const data = event.data as { error?: { class?: string } } | undefined;
    if (data?.error?.class === "managed" && !(await everyInstance(tx, MANAGED_FAILURE))) {
      event = { ...event, data: { ...data, error: { ...data.error, class: "overloaded", message: MANAGED_STEP } } };
    }
  }
  const row = trim(event);
  missing(row);
  await tx`insert into events (created_ms, type, machine_id, data) values (${clock.now()}, ${event.type}, ${event.machineId ?? null}, ${row}::jsonb)`;
}

/**
 * Takes the team's events counter now, as the transaction's next `append` would, and holds it until commit. Each
 * append takes it, so a transaction that writes a row and then an event takes the row first, and one that wrote an
 * event before the same row takes the counter first: the two deadlock. A writer of a row that other transactions write
 * after an event of theirs takes the counter before the row, so every writer takes them in one order. The counter's
 * value is left as it is (a new one starts at 0, so the first event is still 1).
 */
export async function eventsFirst(tx: Tx): Promise<void> {
  await tx`insert into counters (name, value) values ('events', 0) on conflict (team_id, name) do update set value = counters.value`;
}

const CHANNEL = "fleetd_events";
/** The database closes a direct connection at 24 hours: this one is replaced before that. */
export const LISTEN_MAX_AGE_MS = 23 * 60 * 60 * 1000;

export type Listener = {
  /** Replaces the connection when it is old; true when it did. The old one closes first: never two. */
  renew(): Promise<boolean>;
  close(): Promise<void>;
};

/**
 * `wake(team, seq, types)` once per team for the notices that arrive together, with the newest seq and the set of
 * event types seen (undefined when any notice lacked a type, so callers must treat it as unknown and run). A
 * transaction that writes many events (an import, a backlog) notifies once per event, and each wake runs every area's
 * events hook, which reads from its own cursor. `listening()` each time LISTEN is acknowledged, at first and after
 * every reconnect (Bun's client redials a dropped connection by itself), when what was missed has to be read.
 */
export async function listen(
  url: string,
  clock: Clock,
  wake: (team: string, seq: number, types?: ReadonlySet<string>) => void,
  listening: () => void,
  released?: (area: "hosted" | "tailnet") => void,
  jobWake?: (team: string, message: boolean) => void,
): Promise<Listener> {
  let sql: SQL;
  let subscription: SQL.ListenSubscription;
  let opened = 0;
  /** The teams noticed since the last wake, each with its newest seq and event types (undefined = unknown). */
  const noticed = new Map<string, { seq: number; types: Set<string> | undefined }>();
  const wakeAll = () => {
    const teams = [...noticed];
    noticed.clear();
    for (const [team, info] of teams) wake(team, info.seq, info.types);
  };
  const open = async () => {
    sql = new SQL({ url, max: 1 });
    const notice = (payload: string) => {
      if (payload === "released-hosted") return released?.("hosted");
      if (payload === "released-tailnet") return released?.("tailnet");
      // Cross-instance wake for a soonKind job (src/jobs.ts `addJob`): no colon, so older releases ignore it cleanly.
      if (payload.startsWith("job=") || payload.startsWith("message=")) {
        const team = payload.slice(payload.indexOf("=") + 1);
        if (team) jobWake?.(team, payload.startsWith("message="));
        return;
      }
      const first = payload.indexOf(":");
      if (first <= 0) return;
      const team = payload.slice(0, first);
      const second = payload.indexOf(":", first + 1);
      const seqStr = second < 0 ? payload.slice(first + 1) : payload.slice(first + 1, second);
      if (!seqStr) return;
      const type = second < 0 ? undefined : payload.slice(second + 1) || undefined;
      if (noticed.size === 0) setImmediate(wakeAll);
      const prev = noticed.get(team);
      const seq = Math.max(prev?.seq ?? 0, Number(seqStr));
      if (!prev) {
        noticed.set(team, { seq, types: type === undefined ? undefined : new Set([type]) });
      } else {
        prev.seq = seq;
        if (type === undefined) prev.types = undefined;
        else prev.types?.add(type);
      }
    };
    subscription = await sql.listen(CHANNEL, notice, listening);
    opened = clock.now();
  };
  const close = async () => {
    await subscription.unlisten();
    await sql.close();
  };
  await open();
  return {
    async renew() {
      if (clock.now() - opened < LISTEN_MAX_AGE_MS) return false;
      await close();
      await open();
      return true;
    },
    close,
  };
}

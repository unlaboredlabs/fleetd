// Status: one row per project (rows.ts), its work in groups (groups.ts). A row is
// read when someone asks, from the event log and the hub's own records, and read again after any event, so it is never
// older than the last event. One loop follows the freshness deadlines, flipping sources stale or fresh with an event.
import type { ProjectRef, ProjectStatusRow } from "../../shared/contracts.ts";
import { readable } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import { events } from "../store/events.ts";
import { isoMs } from "../store/time.ts";
import { type Flip, Fresh, fresh } from "./fresh.ts";
import { read } from "./rows.ts";

export { fresh, github, train, GITHUB_STALE_MS, TRAIN_STALE_MS } from "./fresh.ts";

const HOUR_MS = 3_600_000;

/** High-frequency events that do not change any project's status row (streamed text, chat activity, agent DMs). */
const IGNORED_STATUS_EVENTS = new Set([
  "thread.progress",
  "chat.activity",
  "chat.delta",
  "chat.typing",
  "agent.messaged",
  "agent.message_updated",
]);

export class Status {
  /** The rows as last read, and the event head they were read at. */
  private rows: { head: number; rows: ProjectStatusRow[]; only?: ProjectRef } | undefined;

  constructor(private readonly hub: Hub) {
    const unsub = events(hub).subscribe((ev) => {
      if (this.rows !== undefined && IGNORED_STATUS_EVENTS.has(ev.type) && this.rows.head === ev.seq - 1) {
        this.rows.head = ev.seq;
      }
    });
    hub.shutdown.signal.addEventListener("abort", unsub, { once: true });
  }

  /** Every project's row, by title, as of the last event (no caller's filter). */
  all(): ProjectStatusRow[] {
    const head = events(this.hub).head();
    if (this.rows?.head !== head || this.rows.only) this.rows = { head, rows: read(this.hub, fresh(this.hub), this.hub.clock.now()) };
    return this.rows.rows;
  }

  /** One row per project the caller reads, by title. */
  projectRows(caller: Caller): ProjectStatusRow[] {
    return this.all().filter((r) => readable(caller, r.projectRef.machineId));
  }

  /** One project's row; undefined when the caller reads no such project. */
  project(caller: Caller, r: ProjectRef): ProjectStatusRow | undefined {
    if (!readable(caller, r.machineId)) return undefined;
    const head = events(this.hub).head();
    if (this.rows?.head !== head) this.rows = { head, only: r, rows: read(this.hub, fresh(this.hub), this.hub.clock.now(), r) };
    const { only } = this.rows;
    if (only && only.machineId === r.machineId && only.projectId === r.projectId) return this.rows.rows[0];
    return this.all().find((row) => row.projectRef.machineId === r.machineId && row.projectRef.projectId === r.projectId);
  }

  private emitFlip(flip: Flip): void {
    try {
      events(this.hub).append(
        flip.kind === "stale"
          ? {
              at: isoMs(this.hub.clock.now()),
              type: "source.stale",
              summary: `${flip.source} stale: ${flip.reason}`,
              data: { source: flip.source, sinceMs: flip.sinceMs, reason: flip.reason },
            }
          : {
              at: isoMs(this.hub.clock.now()),
              type: "source.fresh",
              summary: `${flip.source} live again`,
              data: { source: flip.source, staleMs: flip.staleMs },
            },
      );
    } catch (error) {
      console.error("status: source event:", error);
    }
  }

  /** One pass of the follower: every due flip as an event; returns how long to sleep before the next deadline. */
  tick(): number {
    const f = fresh(this.hub);
    if (!(f instanceof Fresh)) return HOUR_MS;
    for (const flip of f.check(this.hub.clock.now())) this.emitFlip(flip);
    const deadline = f.nextDeadline();
    return deadline === undefined ? HOUR_MS : Math.min(HOUR_MS, Math.max(0, deadline - this.hub.clock.now()));
  }

  /** The follower: freshness flips at their deadlines, and at once on a fresh flip. Runs until the hub stops. */
  run(): void {
    const signal = this.hub.shutdown.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = () => {
      clearTimeout(timer);
      if (signal.aborted) return;
      timer = setTimeout(next, this.tick());
    };
    const f = fresh(this.hub);
    // A stand-in made under this area's name first (D354) has no deadlines to follow.
    if (!(f instanceof Fresh)) {
      console.warn("status: another area made status_fresh first; source freshness isn't followed");
      return;
    }
    const unsubscribe = f.onNotify(() => queueMicrotask(next));
    signal.addEventListener("abort", () => (clearTimeout(timer), unsubscribe()), { once: true });
    next();
  }
}

export const status = (hub: Hub) => hub.area("status", (h) => new Status(h));

/** Every project's status row at the last event, for factory_status and the other areas that read them. */
export const statusRows = (hub: Hub, _nowMs?: number): ProjectStatusRow[] => status(hub).all();

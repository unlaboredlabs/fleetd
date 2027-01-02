// The event tools (the hub's api/tools.ts): `events_wait` long-polls the team's events, `events_list` pages back
// through one project's. Both leave out what the key may not read, and events of a bot hidden from whoever is looking,
// as the app's stream does.
//
// The hub's wait sleeps on its log's in-memory listeners. Here a wait reads the rows in short transactions and
// sleeps between them on the instance's wake (`Waits`), which the events' NOTIFY rings for the team; it holds no
// transaction while it sleeps.
import type { EventsListInput, EventsListOutput, EventsWaitInput, EventsWaitOutput, HubEvent } from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import { type Caller, type Db, requireRole, together, type Tx } from "../area.ts";
import { waitingFor } from "../chat/cards.ts";
import { sharedEvents } from "../chat/memory_events.ts";
import { aboutBots, shows } from "../event_bots.ts";
import { type Hidden, hiddenHere, seeingAll } from "../hidden.ts";
import { botKey, byKey, bySystem, viewing } from "../viewer.ts";
import { head, someoneElses, visible } from "./channel.ts";

const PAGE = 100;

type Row = { seq: string; type: string; data: Omit<HubEvent, "seq"> };
const numbered = (row: Row) => ({ ...row.data, type: row.type, seq: Number(row.seq) }) as HubEvent;

/**
 * One page after `after`, with the cursor to resume from: past every event looked at when there are no more.
 *
 * The head is read before the rows. A team's events commit in the order of their numbers (the counter's row stays
 * locked until commit), so every event up to the head read first is in the rows read after it. Read the other way
 * round, an event committed between the two reads would be in the head but not the rows, and the cursor would pass
 * it for good.
 * Only what the asker sees: an event of a hidden bot isn't in the page, and the cursor goes past it all the same.
 */
async function page(tx: Tx, after: number, types: string[] | undefined, machineId: string | undefined): Promise<{ events: HubEvent[]; cursor: number; more: boolean }> {
  const top = await head(tx);
  const rows = await tx<Row[]>`select seq, type, data from events where seq > ${after}
    and (${types === undefined} or type = any(${tx.array(types ?? [], "text")}))
    and (${machineId ?? null}::text is null or machine_id = ${machineId ?? null})
    order by seq limit ${PAGE + 1}`;
  const more = rows.length > PAGE;
  const events = rows.slice(0, PAGE).map(numbered);
  const cursor = more ? (events[PAGE - 1]?.seq ?? after) : Math.max(after, top, events.at(-1)?.seq ?? 0);
  return { events, cursor, more };
}

/** Those of `events` that whoever `hidden` is hidden from may be told of, in a transaction that sees every bot. */
async function shownOf(tx: Tx, events: HubEvent[], hidden: Hidden): Promise<HubEvent[]> {
  if (hidden.bots.size === 0 || events.length === 0) return events;
  const about = await aboutBots(tx, events);
  return events.filter((event) => shows(about.get(event.seq), hidden));
}

/** Whose bot an event is takes seeing every bot: what is found is only used to leave events out. */
const everyBot = bySystem("which bots a page of events is about, to leave out those the reader doesn't see");

/** A wake armed before a read: rung by the team's next notice, the instance's stop, or `wait`'s time. */
export type Wake = { readonly rung: Promise<void>; ring(): void };

/** Who waits on which team's events, on this instance: rung when a notice for the team comes. */
export class Waits {
  private readonly waiting = new Map<string, Set<() => void>>();
  /** The instance stops: every wait returns what it has, as the hub's do on shutdown. */
  stopped = false;

  ring(team: string | undefined): void {
    const teams = team === undefined ? [...this.waiting.keys()] : [team];
    for (const t of teams) {
      for (const wake of this.waiting.get(t) ?? []) wake();
      this.waiting.delete(t);
    }
  }

  /** Rings every wait now and every one armed after. */
  stop(): void {
    this.stopped = true;
    this.ring(undefined);
  }

  /**
   * A wake for the team's next notice, armed before the read it follows: a notice that comes while the rows are read
   * rings it, so the wait after the read doesn't sleep through it.
   */
  arm(team: string): Wake {
    let ring = () => {};
    const rung = new Promise<void>((resolve) => {
      ring = () => {
        this.waiting.get(team)?.delete(ring);
        resolve();
      };
    });
    if (this.stopped) ring();
    else this.waiting.set(team, (this.waiting.get(team) ?? new Set()).add(ring));
    return { rung, ring };
  }

  /** Until `wake` rings or `ms` passes, whichever comes first. */
  async wait(wake: Wake, ms: number): Promise<void> {
    let timer: Timer | undefined;
    await Promise.race([wake.rung, new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, ms))))]);
    clearTimeout(timer);
    wake.ring();
  }
}

/** Returns at once when visible events follow `cursor`, else waits, through events this key can't see. */
export async function eventsWait(db: Db, waits: Waits, team: string, caller: Caller, input: EventsWaitInput, clock: Clock): Promise<EventsWaitOutput> {
  if (input.machineId !== undefined) requireRole(caller, "read", input.machineId);
  const deadline = clock.now() + (input.timeoutSec ?? 50) * 1000;
  // A cursor past head (a restored database) waits for new events from head.
  let cursor = await db.transaction(team, async (tx) => Math.min(input.cursor ?? (await head(tx)), await head(tx)));
  for (;;) {
    const remaining = Math.max(0, deadline - clock.now());
    const wake = waits.arm(team);
    const found = await viewing(byKey(caller), () => db.transaction(team, async (tx) => {
      const [read, hidden] = await together(page(tx, cursor, input.types, input.machineId), hiddenHere(tx));
      const shared = await sharedEvents(read.events, (load) => load(tx));
      return { ...read, hidden, shown: shared.filter((event) => visible(caller, event)) };
    }));
    const { hidden } = found;
    const left = hidden.bots.size === 0 ? found.shown : await viewing(everyBot, () => db.transaction(team, (tx) => shownOf(tx, found.shown, hidden)));
    const read = { ...found, shown: left.map((event) => waitingFor(caller, event)) };
    cursor = Math.max(cursor, read.cursor);
    if (read.shown.length > 0 || (remaining === 0 && !read.more) || waits.stopped) {
      wake.ring();
      const next = read.more ? `More events are ready: call events_wait with cursor ${cursor} now.` : `Call events_wait with cursor ${cursor} to keep waiting.`;
      return { events: read.shown, cursor, more: read.more, next };
    }
    // Only events this key can't see: read on at once; nothing new: sleep until a notice or the deadline.
    if (read.events.length === 0) await waits.wait(wake, Math.min(remaining, 30_000));
    else wake.ring();
  }
}

/**
 * One project's events before `before` (the newest without it), newest first; `hubWide` adds those of no project.
 * Only what the asker sees: a page of the events of whoever asks.
 */
export async function eventsList(tx: Tx, caller: Caller, input: EventsListInput): Promise<EventsListOutput> {
  const r = input.projectRef;
  requireRole(caller, "read", r.machineId);
  const limit = input.limit ?? 50;
  let before = input.before ?? Number.MAX_SAFE_INTEGER;
  const types = input.types;
  // When Activity asks for `chat.activity`, also return legacy `chat.message` system rows (old stored system lines,
  // never deleted from chat_messages; normal messages and open held-memory waits excluded).
  const wantLegacySystem = types !== undefined && types.includes("chat.activity") && !types.includes("chat.message");
  const list = tx.array([...new Set(types)], "text");
  const hidden = await hiddenHere(tx);
  // A bot that is hidden has no events of its own, as one that doesn't exist.
  const seen = !hidden.bots.has(botKey(r));
  // A page of hidden rows must not strand older, shared Activity without a usable `before` cursor.
  const events: HubEvent[] = [];
  for (;;) {
    const projectRows = types === undefined
      ? tx`select seq, type, data from events where ${seen} and machine_id = ${r.machineId} and project_id = ${r.projectId} and seq < ${before}::bigint
          order by seq desc limit ${limit + 1}`
      : tx`select hit.seq, hit.type, hit.data from unnest(${list}) as requested(type)
          cross join lateral (
            select seq, type, data from events where ${seen} and machine_id = ${r.machineId} and project_id = ${r.projectId}
              and type = requested.type and seq < ${before}::bigint order by seq desc limit ${limit + 1}
          ) hit`;
    const rows = await tx<Row[]>`
      (${projectRows})
      union all
      (select e.seq, e.type, e.data from events e where ${wantLegacySystem && seen} and e.machine_id = ${r.machineId} and e.project_id = ${r.projectId} and e.seq < ${before}::bigint
          and e.type = 'chat.message' and e.data #>> '{data,author}' = 'system'
          and coalesce(e.data #>> '{data,message,remembered,hold}', '') <> 'waiting'
          and not exists (
            select 1 from events a
            where a.team_id = e.team_id and a.machine_id = e.machine_id and a.project_id = e.project_id
              and a.type = 'chat.activity' and a.created_ms = e.created_ms
              and a.data #>> '{data,memoryId}' = e.data #>> '{data,messageId}'
          )
        order by e.seq desc limit ${limit + 1})
      union all
      (select seq, type, data from events where ${input.hubWide === true} and machine_id is null and project_id is null and seq < ${before}::bigint
        and (${types === undefined} or type = any(${list})) order by seq desc limit ${limit + 1})
      order by seq desc limit ${limit + 1}`;
    const read = rows.map(numbered);
    const page = (hidden.bots.size === 0 ? read : await viewing(everyBot, () => seeingAll(tx, hidden, () => shownOf(tx, read, hidden)))).filter((e) => !someoneElses(caller, e));
    const shared = await sharedEvents(page, (load) => load(tx), wantLegacySystem);
    for (const event of shared) events.push(waitingFor(caller, event));
    if (events.length > limit || rows.length <= limit) return { events: events.slice(0, limit), more: events.length > limit };
    before = Number(rows.at(-1)!.seq);
  }
}

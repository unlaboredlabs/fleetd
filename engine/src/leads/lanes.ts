// The apps' `live` message (the hub's app_ws/live), for the leads' lanes: what each lead does now, which the chat's
// turn line, the bot in the reply's place while a bot's computer starts (its start's `starting` steps) and
// the lists' bots draw from. Without it the apps see no lead do anything but "Working".
//
// What the hub keeps in memory, and where it is here:
// - A pump per socket, reading every lane in scope on a tick. Here the instance holding a lead's machine's socket reads
//   its followed leads' trackers (./activity.ts) on TICK_MS and sends each lane that changed to the sockets here that
//   watch it and to every other live instance over the peer server (POST /leads/lanes), the peers as the beat last read
//   them: in memory, never a row or an event. A lane whose tracker went (its follow ended, its socket
//   left) is sent once more, with nothing to say.
// - A lane's status: the hub's from its lead and its thread as its executor holds them. Here the orders board's own
//   (src/orders/board.ts `leadLane`: parked, waiting, starting, stalled…), read off the lead's row and its thread as
//   the machine's stream last wrote it, again whenever its tracker moves and at least every READ_MS: the apps take a
//   live lane's status over the board's. Only the lead's current thread is its lane: one a fresh session left says
//   nothing while its tracker idles out.
// - The scope: `agent` (one lane: a project's lead, `lead:<machine>/<project>`, the phone's chat), `board` (every lead
//   the key reads, the desktop's). A subscribe's first frame is `full`: the lanes in scope now, each read from the
//   instance holding its machine (./activity.ts `livesOf`), with no transaction open. Lanes that change meanwhile wait
//   for it and go after it. A lane goes only to a socket whose person sees its bot, asked as it is sent. A task's lane and `focus` alone aren't sent: the orders board reads them
//   (`orders_board`), and no machine, slot or streamed text rides along (the chat has its `chat_delta`).
// - A new `live` replaces the socket's subscription; one with no scope ends it, and so does the socket's close.
import type { Lead, LiveFrame, LiveLane, ProjectRef, ThreadRef } from "fleetd/contracts";
import { jsTake, type LiveParts } from "fleetd/hub/executor/activity_tracker";
import { type From, listed, type Sees, seesOf } from "../app/sees.ts";
import { allows, type AppHandler, type Caller, perInstance, type Service, type Tx } from "../area.ts";
import { seen } from "../hidden.ts";
import { failure } from "../log.ts";
import { leadLane } from "../orders/board.ts";
import { seenOf, type ThreadSeen } from "../orders/sources.ts";
import { tracked } from "../tasks/executor/store.ts";
import { bySystem, viewing } from "../viewer.ts";
import { activities, livesOf } from "./activity.ts";
import { leadWithThread } from "./leads.ts";
import { DEAD_SECONDS } from "../link/rows.ts";

export const LANES_PATH = "/leads/lanes";
/** How often a pass looks at what the leads tracked here do. */
export const TICK_MS = 250;
/**
 * How long a thread found to run no lead is taken for one before it is read again. A lead's session sends events before
 * its launch returns and names it in the lead's row, which takes a while on a computer that has to start first.
 */
const NO_LEAD_RECHECK_MS = 5_000;
/** The most a peer's lanes may weigh, as received. */
const LANES_BYTES_MAX = 1 << 20;

/** One pass reads for every socket here and on the other instances; each gets only what its person sees. */
const everyBot = bySystem("one pass of the live board for every socket, cut to what each one sees");

/** A lane that changed, for a team's sockets: whose machine it is on, for who may read it, and its bot (an instance of
 * an earlier release leaves that out). */
type Moved = { team: string; machineId: string; r?: ProjectRef; lane: LiveLane };
type Scope = { team: string; caller: Caller; sees: Sees; board: boolean; agent?: string; send(frame: unknown): boolean };
/** A lane with its bot, asked about as it is sent. */
type Shown = { bot: ProjectRef; lane: LiveLane };
type Watch = Scope & { held?: Shown[]; parked: Map<string, Shown>; refresh?: boolean };

/** contracts' `lead_lane_id`: `lead:<machine>/<project>`, cut to 80 UTF-16 units (the hub's live/lanes.ts). */
const leadLaneId = (r: ProjectRef) => jsTake(`lead:${r.machineId}/${r.projectId}`, 80);

/** The project a lead lane names, or undefined. */
function projectOf(laneId: string): ProjectRef | undefined {
  if (!laneId.startsWith("lead:")) return undefined;
  const rest = laneId.slice(5);
  const slash = rest.indexOf("/");
  if (slash < 0) return undefined;
  const r = { machineId: rest.slice(0, slash), projectId: rest.slice(slash + 1) };
  return /^[a-z0-9-]{1,32}$/.test(r.machineId) && r.projectId !== "" ? r : undefined;
}

/** A lane's bot: its id may have been cut. */
const botOf = (m: Moved): ProjectRef | undefined => m.r ?? projectOf(m.lane.laneId);

const threadKey = (team: string, r: ThreadRef) => `${team}\u0000${r.machineId}\u0000${r.threadId}`;

/** How often a tracked lead's row and thread are read again with nothing moving in its tracker (the hub's board tick). */
export const READ_MS = 1000;

/** What a lead lane's status is read from, as the board reads it: the lead with its state, and its thread as the
 * machine's stream last said. */
export type Said = { lead: Lead; thread?: ThreadSeen };

/** A project's lead and its thread's status now; undefined for a project with no lead. */
export async function said(tx: Tx, service: Service, r: ProjectRef): Promise<Said | undefined> {
  const found = await leadWithThread(tx, service, r);
  if (!found) return undefined;
  const { lead } = found;
  const t = await tracked(tx, found.thread);
  const thread = seenOf(t?.summary, t);
  return { lead, ...(thread ? { thread } : {}) };
}

/**
 * A lead's lane: its status as the orders board says it (`leadLane`, src/orders/board.ts: parked, waiting, starting,
 * stalled…), and what its tracker says it does now while it works. No sparkline: absent means unchanged to the apps.
 */
export function laneOf(s: Said, parts: LiveParts | undefined): LiveLane {
  const live = parts && { ...(parts.activity ? { activity: parts.activity } : {}), ...(parts.tokens ? { tokens: parts.tokens } : {}) };
  const lane = leadLane(s.lead, "", { ...(s.thread ? { thread: s.thread } : {}), live }, undefined);
  return { ...(lane.live ?? { status: lane.status }), laneId: leadLaneId(s.lead.projectRef) };
}

const frame = (at: string, full: boolean, lanes: LiveLane[]): LiveFrame & { t: "live" } => ({ t: "live", at, full, lanes, text: [] });

/** Whether a socket's scope takes a team's lane. */
function takes(w: Watch, m: Moved): boolean {
  const bot = botOf(m);
  if (w.team !== m.team || !bot || !w.sees(bot) || !allows(w.caller, "read", m.machineId)) return false;
  return w.board || w.agent === m.lane.laneId;
}

async function parkedLeads(tx: Tx): Promise<ProjectRef[]> {
  return tx<ProjectRef[]>`select l.machine_id as "machineId", l.project_id as "projectId"
    from usage_state u cross join lateral jsonb_array_elements(u.state -> 'parked') as park
    join leads l on l.thread_id = park #>> '{thread,threadId}' and coalesce(l.thread_machine, l.machine_id) = park #>> '{thread,machineId}'
    where u.open and park ->> 'kind' = 'lead'`;
}

function parkChanges(w: Watch, projects: ProjectRef[]): Shown[] {
  const next = new Set<string>();
  const changed: Shown[] = [];
  for (const project of projects) {
    const laneId = leadLaneId(project);
    if ((!w.board && w.agent !== laneId) || !w.sees(project) || !allows(w.caller, "read", project.machineId)) continue;
    next.add(laneId);
    if (w.parked.has(laneId)) continue;
    w.parked.set(laneId, { bot: project, lane: { laneId, status: "idle" } });
    changed.push({ bot: project, lane: { laneId, status: "parked" } });
  }
  for (const [id, parked] of w.parked) {
    if (next.has(id)) continue;
    w.parked.delete(id);
    // One whose bot its person was taken off meanwhile ends unsaid.
    if (w.sees(parked.bot)) changed.push(parked);
  }
  return changed;
}

function trackerLanes(w: Watch, lanes: Shown[]): Shown[] {
  return lanes.filter(({ lane }) => {
    const parked = w.parked.get(lane.laneId);
    if (!parked) return true;
    parked.lane = lane;
    return false;
  });
}

/** This instance's lanes sent, and the sockets watching them. */
export class LeadLanes {
  private readonly watches = new Map<string, Watch>();
  private readonly hooked = new Set<string>();
  /** What was last sent of each lead lane tracked here, by team and lane. */
  private readonly sent = new Map<string, { moved: Moved; json: string }>();
  /** What each lead lane tracked here was last read from, when, and its tracker then. */
  private readonly read = new Map<string, { said: Said; atMs: number; moved: string }>();
  private running: Promise<void> | undefined;
  /** Which project's lead runs in a thread tracked here, or none, as read at `atMs`. */
  private readonly leads = new Map<string, { r?: ProjectRef; atMs: number }>();
  /** The other live instances' peer addresses, read at the beat. */
  private peers: string[] = [];
  private peersAtMs = Number.NEGATIVE_INFINITY;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly service: Service) {}

  /** The tick starts as the instance does (one started with no timers has none), and stops with its drain. */
  start(): void {
    this.timer ??= setInterval(() => {
      if (!this.busy) void this.pass();
    }, TICK_MS);
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  private async refreshPeers(): Promise<void> {
    const { db, instance } = this.service;
    const rows = await db.sql<{ address: string }[]>`
      select address from instances where instance_id <> ${instance.id} and seen_at > now() - make_interval(secs => ${DEAD_SECONDS})`;
    this.peers = rows.map((row) => row.address);
    this.peersAtMs = this.service.clock.now();
  }

  /** The other live instances, read again; leads of threads no longer tracked here forgotten. */
  async beat(): Promise<void> {
    const followed = activities(this.service).followed();
    const followedKeys = new Set(followed.map(({ team, r }) => threadKey(team, r)));
    for (const key of this.leads.keys()) if (!followedKeys.has(key)) this.leads.delete(key);
    if (this.service.timers && followed.length === 0 && this.sent.size === 0 && this.service.clock.now() - this.peersAtMs < 60_000) return;
    await this.refreshPeers();
  }

  private async findLeads(followed: { team: string; r: ThreadRef }[], now: number): Promise<void> {
    const due = new Map<string, ThreadRef[]>();
    for (const { team, r } of followed) {
      const known = this.leads.get(threadKey(team, r));
      if (known && (known.r || now - known.atMs < NO_LEAD_RECHECK_MS)) continue;
      const threads = due.get(team) ?? [];
      threads.push(r);
      due.set(team, threads);
    }
    for (const [team, threads] of due) {
      const rows = await this.service.db.transaction(team, (tx) => tx<{ machineId: string; threadId: string; machine_id: string; project_id: string }[]>`
        select wanted."machineId", wanted."threadId", lead.machine_id, lead.project_id
        from jsonb_to_recordset(${threads}::jsonb) as wanted("machineId" text, "threadId" text)
        join leads lead on coalesce(lead.thread_machine, lead.machine_id) = wanted."machineId" and lead.thread_id = wanted."threadId"`);
      for (const thread of threads) this.leads.set(threadKey(team, thread), { atMs: now });
      for (const row of rows) this.leads.set(threadKey(team, row), { r: { machineId: row.machine_id, projectId: row.project_id }, atMs: now });
    }
  }

  /**
   * A socket's subscription: its earlier one ends, and its first frame is the lanes in scope now, read with no
   * transaction open. Its close ends it.
   */
  async watch(connection: string, w: Scope, onClose: (fn: () => void) => void): Promise<void> {
    const watch: Watch = { ...w, held: [], parked: new Map() };
    this.watches.set(connection, watch);
    if (!this.hooked.has(connection)) {
      this.hooked.add(connection);
      onClose(() => {
        this.watches.delete(connection);
        this.hooked.delete(connection);
      });
    }
    const read = await this.now(watch).catch((error: unknown) => {
      console.warn(`leads: the live lanes of a subscribe weren't read: ${failure(error)}`);
      return [] as Shown[];
    });
    if (this.watches.get(connection) !== watch) return;
    // Their person may have been taken off a bot while the lanes were read.
    const now = (all: Shown[]) => all.filter((l) => watch.sees(l.bot)).map((l) => l.lane);
    const lanes = now(read);
    const held = now(trackerLanes(watch, watch.held ?? []));
    delete watch.held;
    if (!watch.send(frame(new Date(this.service.clock.now()).toISOString(), true, lanes))) return void this.watches.delete(connection);
    if (held.length > 0 && !watch.send(frame(new Date(this.service.clock.now()).toISOString(), false, held))) this.watches.delete(connection);
  }

  unwatch(connection: string): void {
    this.watches.delete(connection);
  }

  /**
   * The lanes in a scope now: each lead it names, from the instance holding its machine.
   * Only what the asker sees: the query says itself which bots are hidden.
   */
  private async now(w: Watch): Promise<Shown[]> {
    const only = w.agent === undefined ? undefined : projectOf(w.agent);
    if (!w.board && only === undefined) return [];
    const found = await this.service.db.transaction(w.team, (tx) =>
      tx<{ machine_id: string; project_id: string; thread_id: string; on: string }[]>`select machine_id, project_id, thread_id, coalesce(thread_machine, machine_id) as on
        from leads where ${seen(tx, tx`machine_id`, tx`project_id`)}`);
    const leads = found.filter((l) => allows(w.caller, "read", l.machine_id) && (w.board || (l.machine_id === only?.machineId && l.project_id === only.projectId)));
    const lives = await livesOf(this.service, w.team, leads.map((l) => ({ machineId: l.on, threadId: l.thread_id })));
    const parts = leads.map((l) => lives.get(`${l.on}\u0000${l.thread_id}`));
    return this.service.db.transaction(w.team, async (tx) => {
      const lanes = await Promise.all(
        leads.map(async (l, i) => {
          if (parts[i] === undefined) return undefined;
          const bot = { machineId: l.machine_id, projectId: l.project_id };
          const s = await said(tx, this.service, bot);
          return s && s.lead.threadId === l.thread_id ? { bot, lane: laneOf(s, parts[i]) } : undefined;
        }),
      );
      const parked = parkChanges(w, await parkedLeads(tx));
      return [...trackerLanes(w, lanes.filter((l): l is Shown => l !== undefined)), ...parked];
    });
  }

  usageChanged(team: string | undefined, types?: ReadonlySet<string>): void {
    if (types && !["thread.usage_limited", "usage.resumed", "thread.interrupted", "lead.started"].some(type => types.has(type))) return;
    for (const watch of this.watches.values()) if (!team || watch.team === team) watch.refresh = true;
  }

  private async refreshParks(): Promise<void> {
    const due = [...this.watches].filter(([, watch]) => watch.refresh && !watch.held);
    for (const [team, watches] of Map.groupBy(due, ([, watch]) => watch.team)) {
      for (const [, watch] of watches) watch.refresh = false;
      const projects = await this.service.db.transaction(team, parkedLeads);
      for (const [connection, watch] of watches) {
        if (this.watches.get(connection) !== watch) continue;
        const lanes = parkChanges(watch, projects).map((l) => l.lane);
        if (lanes.length && !watch.send(frame(new Date(this.service.clock.now()).toISOString(), false, lanes))) this.watches.delete(connection);
      }
    }
  }

  /** Hands lanes that changed to the sockets here whose scope takes them; a socket gone ends its subscription. */
  deliver(moved: readonly Moved[]): void {
    const at = new Date(this.service.clock.now()).toISOString();
    for (const [connection, w] of this.watches) {
      const lanes = trackerLanes(w, moved.filter((m) => takes(w, m)).map((m) => ({ bot: botOf(m)!, lane: m.lane })));
      if (lanes.length === 0) continue;
      if (w.held) w.held.push(...lanes);
      else if (!w.send(frame(at, false, lanes.map((l) => l.lane)))) this.watches.delete(connection);
    }
  }

  /** The pass running now, if any, finished. */
  async settled(): Promise<void> {
    await this.running;
  }

  /** A pass runs now: the tick skips rather than piling passes up behind a slow one. */
  get busy(): boolean {
    return this.running !== undefined;
  }

  /** One pass at a time: the lead lanes tracked here that changed since the last, to the apps on every instance. */
  async pass(): Promise<void> {
    while (this.running !== undefined) await this.running;
    const run = viewing(everyBot, () => this.once())
      .catch((error: unknown) => console.warn(`leads: a live lanes pass failed: ${failure(error)}`))
      .finally(() => {
        if (this.running === run) this.running = undefined;
      });
    this.running = run;
    await run;
  }

  private async once(): Promise<void> {
    await this.refreshParks();
    const nowMs = this.service.clock.now();
    type Tracked = { team: string; thread: ThreadRef; r: ProjectRef; key: string; parts: LiveParts | undefined; moved: string };
    const here: Tracked[] = [];
    const followed = activities(this.service).followed();
    await this.findLeads(followed, nowMs);
    for (const { team, r: thread } of followed) {
      const r = this.leads.get(threadKey(team, thread))?.r;
      if (!r) continue;
      const parts = activities(this.service).live(team, thread);
      here.push({ team, thread, r, key: `${team}\u0000${leadLaneId(r)}`, parts, moved: JSON.stringify(parts ? [parts.activity ?? null, parts.tokens ?? null, parts.runActive] : null) });
    }
    const keys = new Set(here.map((h) => h.key));
    // A lead no longer tracked here: its lane says nothing more of what it does, once, with its status as it is then.
    const gone = [...this.sent.values()].filter((s) => !keys.has(`${s.moved.team}\u0000${s.moved.lane.laneId}`)).map((s) => s.moved);
    // The rows are read again for a lane whose tracker moved, one read READ_MS ago or more, and one gone.
    const stale = new Map<string, Map<string, ProjectRef>>();
    const want = (team: string, key: string, r: ProjectRef) => (stale.get(team) ?? stale.set(team, new Map()).get(team)!).set(key, r);
    for (const h of here) {
      const read = this.read.get(h.key);
      if (!read || read.moved !== h.moved || nowMs - read.atMs >= READ_MS) want(h.team, h.key, h.r);
    }
    for (const m of gone) want(m.team, `${m.team}\u0000${m.lane.laneId}`, botOf(m)!);
    for (const [team, wanted] of stale) {
      const found = await this.service.db.transaction(team, async (tx) => {
        const out: [string, Said | undefined][] = [];
        for (const [key, r] of wanted) out.push([key, await said(tx, this.service, r)]);
        return out;
      });
      for (const [key, s] of found) {
        const moved = here.find((h) => h.key === key)?.moved ?? "";
        if (s) this.read.set(key, { said: s, atMs: nowMs, moved });
        else this.read.delete(key);
      }
    }
    const out: Moved[] = [];
    const send = (key: string, moved: Moved) => {
      const json = JSON.stringify(moved.lane);
      if (this.sent.get(key)?.json === json) return;
      this.sent.set(key, { moved, json });
      out.push(moved);
    };
    const sentNow = new Set<string>();
    for (const h of here) {
      const s = this.read.get(h.key)?.said;
      // Only the lead's own thread: one it left (a fresh session) is tracked until it idles out, and says nothing.
      if (!s || s.lead.threadId !== h.thread.threadId) continue;
      sentNow.add(h.key);
      send(h.key, { team: h.team, machineId: h.r.machineId, r: h.r, lane: laneOf(s, h.parts) });
    }
    for (const [key, { moved }] of this.sent) {
      if (sentNow.has(key)) continue;
      const s = this.read.get(key)?.said;
      send(key, { ...moved, lane: s ? laneOf(s, undefined) : { laneId: moved.lane.laneId, status: "idle" } });
      this.sent.delete(key);
      this.read.delete(key);
    }
    if (out.length === 0) return;
    this.deliver(out);
    if (this.service.timers && nowMs - this.peersAtMs >= 10_000) await this.refreshPeers().catch(() => undefined);
    // Every other live instance, once each, without waiting: a slow or gone one costs this one try.
    for (const address of this.peers) {
      void this.service.peer(address, LANES_PATH, { lanes: out }).catch(() => undefined);
    }
  }
}

export const leadLanes = perInstance((service) => new LeadLanes(service));

/** The app's `live` message: its socket's lead lanes, those its key may read. */
export const watchLive: AppHandler = async (from: From, message, service) => {
  const lanes = leadLanes(service);
  lanes.unwatch(from.connection);
  const m = message as { board?: unknown; agent?: unknown };
  const board = m.board === true;
  const agent = typeof m.agent === "string" && m.agent !== "" ? m.agent : undefined;
  if (!board && agent === undefined) return;
  // Until then `takes` lets no lane through.
  await listed(from);
  await lanes.watch(from.connection, { team: from.team, caller: from.caller, sees: seesOf(from), board, ...(agent ? { agent } : {}), send: (f) => from.send(f) }, (fn) => from.onClose?.(fn));
};

/** POST /leads/lanes, from the instance a lead is tracked on: each lane to the sockets here whose scope takes it. */
export async function onLanes(request: Request, service: Service): Promise<Response> {
  const size = Number(request.headers.get("content-length") ?? 0);
  if (size > LANES_BYTES_MAX) return Response.json({}, { status: 413 });
  const body = (await request.json().catch(() => undefined)) as { lanes?: unknown } | undefined;
  if (!Array.isArray(body?.lanes)) return Response.json({}, { status: 400 });
  const moved = (body.lanes as Partial<Moved>[]).filter(
    (m): m is Moved => typeof m.team === "string" && typeof m.machineId === "string" && typeof m.lane?.laneId === "string" && typeof m.lane.status === "string" && projectOf(m.lane.laneId)?.machineId === m.machineId && (m.r === undefined || (m.r?.machineId === m.machineId && typeof m.r.projectId === "string")),
  );
  leadLanes(service).deliver(moved);
  return Response.json({});
}

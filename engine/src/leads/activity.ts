// What each followed thread is doing now (the hub's hub/executor/activity.ts `Activities`): its open tool calls, its
// streamed text and the replies its run completed, its tokens and its sparkline, for a lead's `nudge`, its reply
// streamed into the chat, and the orders board's lanes. The tracker itself is the package's own
// (`fleetd/hub/executor/activity_tracker`).
//
// What the hub keeps in memory, and where it is here:
// - One tracker per followed thread, fed every thread event the executor gets. Here the same, per instance, for the
//   threads of the machines whose sockets it holds. This module owns the executor's one `sinks.thread` slot, set as
//   the instance starts (a second reader would turn it into a list). The feed is in
//   memory and never throws: it runs in the executor's event path. Nothing is stored per delta.
// - A read of a thread anywhere: here, on the instance holding its machine's socket, or from that instance over the
//   peer server (POST /leads/live), within the peer's bound. A holder that is gone, restarting or slow answers
//   "nothing live" (undefined), never an error, and no read waits inside a transaction. What a holder last said is
//   kept a moment, for the board, which doesn't wait for one held up by its own work (`livesSoon`).
// - Trackers end with their follow, and idle ones go after TRACKER_IDLE_MS. Here also those of a machine whose socket
//   left this instance, at the next read or beat: a machine that links to another instance starts afresh there, as
//   after a hub restart.
import type { ThreadRef } from "fleetd/contracts";
import { ActivityTracker, type LiveParts, liveParts, TRACKER_IDLE_MS } from "fleetd/hub/executor/activity_tracker";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { ThreadEventFrame } from "fleetd/shared/sessions";
import { addJob, perInstance, type Service } from "../area.ts";
import { links } from "../link/area.ts";
import { type Holder, holders } from "../link/rows.ts";
import { failure } from "../log.ts";
import { executors } from "../tasks/executor/index.ts";
import { leadOfThread } from "./lead_wakes.ts";
import { MIRROR_JOB } from "./mirror.ts";

export type { LiveParts };

/** The peer path a reader on another instance asks the holder at. */
export const LIVE_PATH = "/leads/live";
const LIVE_BATCH = 64;
/** How long the board waits for another instance's lanes while it has what that instance said a moment ago. */
export const SOON_MS = 100;
/** How old that may be. */
export const SAID_MS = 15_000;

type Entry = { team: string; machineId: string; threadId: string; tracker: ActivityTracker; ready: boolean; lastMs: number };

const keyOf = (team: string, r: ThreadRef) => `${team}\u0000${r.machineId}\u0000${r.threadId}`;

/** This instance's trackers, for the threads of the machines whose sockets it holds. */
export class Activities {
  private readonly trackers = new Map<string, Entry>();
  /** What other instances last said of the threads they follow, nothing live too: until SAID_MS later. */
  private readonly said = new Map<string, { live: LiveParts | undefined; atMs: number }>();

  constructor(private readonly service: Service) {}

  /** One thread event of a followed session, as the executor got it. In memory, and never throws. */
  onThreadEvent(team: string, machineId: string, frame: ThreadEventFrame): void {
    const now = this.service.clock.now();
    const key = keyOf(team, { machineId, threadId: frame.sessionId });
    let entry = this.trackers.get(key);
    if (!entry) this.trackers.set(key, (entry = { team, machineId, threadId: frame.sessionId, tracker: new ActivityTracker(), ready: false, lastMs: now }));
    entry.lastMs = now;
    if (frame.event.type === "snapshot") {
      // Where the session's paths are relative to: its worktree, else its project's workspace root, a row the event
      // path doesn't wait for: it is read on the side and set when it comes.
      const summary = frame.event.summary;
      entry.tracker.setRoot(summary.worktreePath);
      if (!summary.worktreePath) {
        const tracker = entry.tracker;
        void this.service.db
          .transaction(team, (tx) => tx<{ root: string | null }[]>`select data ->> 'workspaceRoot' as root from projects where machine_id = ${machineId} and project_id = ${summary.projectId}`)
          .then(([row]) => {
            if (row?.root) tracker.setRoot(row.root);
          })
          .catch(() => undefined);
      }
      entry.ready = true;
    }
    entry.tracker.apply(frame.event, now);
  }

  /** The live parts of a thread followed here, at the instance's now; undefined until its follow's snapshot came. */
  live(team: string, r: ThreadRef): LiveParts | undefined {
    const key = keyOf(team, r);
    const entry = this.trackers.get(key);
    if (!entry) return undefined;
    // Its socket left: another instance follows it now, from a fresh tracker.
    if (!executors(this.service).liveHere(team, r.machineId)) {
      this.trackers.delete(key);
      return undefined;
    }
    return entry.ready ? liveParts(entry.tracker, this.service.clock.now()) : undefined;
  }

  /** Another instance answered for a thread, or no instance holds its machine. */
  answered(team: string, r: ThreadRef, live: LiveParts | undefined): void {
    this.said.set(keyOf(team, r), { live, atMs: this.service.clock.now() });
  }

  /** What was found of these threads elsewhere in the last SAID_MS; undefined while one of them wasn't asked for. */
  saidOf(team: string, refs: readonly ThreadRef[]): Map<string, LiveParts> | undefined {
    const since = this.service.clock.now() - SAID_MS;
    const out = new Map<string, LiveParts>();
    for (const r of refs) {
      const said = this.said.get(keyOf(team, r));
      if (!said || said.atMs < since) return undefined;
      if (said.live) out.set(`${r.machineId}\u0000${r.threadId}`, said.live);
    }
    return out;
  }

  /** With the instance's beat: forgets what others said too long ago, and drops the trackers of sockets that left, and those idle past TRACKER_IDLE_MS with no run. */
  sweep(): void {
    const now = this.service.clock.now();
    for (const [key, said] of this.said) if (now - said.atMs > SAID_MS) this.said.delete(key);
    for (const [key, entry] of this.trackers) {
      const gone = !executors(this.service).liveHere(entry.team, entry.machineId);
      if (gone || (now - entry.lastMs > TRACKER_IDLE_MS && !entry.tracker.runActive())) this.trackers.delete(key);
    }
  }

  /** The threads followed here whose snapshot came, by team. */
  followed(): { team: string; r: ThreadRef }[] {
    return [...this.trackers.values()].filter((e) => e.ready).map((e) => ({ team: e.team, r: { machineId: e.machineId, threadId: e.threadId } }));
  }

  /** How many threads have a tracker here. */
  size(): number {
    return this.trackers.size;
  }
}

export const activities = perInstance((service) => new Activities(service));

/** This instance's trackers are fed every thread event its executor gets: set once, as the instance starts. */
export function activityFeed(service: Service): void {
  const all = activities(service);
  executors(service).sinks.thread = (team, machineId, frame) => {
    try {
      all.onThreadEvent(team, machineId, frame);
      // A linked machine also stays running between queued turns. The followed view already
      // holds this run's end. Hosted ends queue the mirror durably themselves.
      // A quick run may have finished before the first follow opened. Its completion then
      // arrives only in the snapshot, with a successor keeping the same thread busy.
      const e = frame.event;
      if (machineId !== RUNNER_ID && ((e.type === "run" && e.status === "completed") || (e.type === "snapshot" && e.runs.some((r) => r.status === "completed")))) {
        void service.db.transaction(team, async (tx) => {
          const lead = await leadOfThread(tx, { machineId, threadId: frame.sessionId });
          if (lead) await addJob(tx, MIRROR_JOB, { projectRef: lead.projectRef });
        }).catch((error: unknown) => console.warn(`leads: a completed run's mirror wasn't queued: ${failure(error)}`));
      }
    } catch (error) {
      console.warn(`activity: a thread event not tracked: ${failure(error)}`);
    }
  };
}

/**
 * A thread's live parts wherever its machine's socket is: here, or from the instance holding it. Undefined when
 * nothing is live, or the holder is gone or doesn't answer in the peer's bound. Opens its own short transaction to
 * find the holder: never call it inside one.
 */
export async function liveOf(service: Service, team: string, r: ThreadRef): Promise<LiveParts | undefined> {
  return (await livesOf(service, team, [r])).get(`${r.machineId}\u0000${r.threadId}`);
}

/**
 * Many threads' live parts, by `machineId\u0000threadId`: their machines' holders found in one short transaction, then
 * asked in batches per holder. Only threads with live parts are in the answer. Never call it inside a
 * transaction.
 */
export async function livesOf(service: Service, team: string, refs: readonly ThreadRef[]): Promise<Map<string, LiveParts>> {
  const out = new Map<string, LiveParts>();
  const key = (r: ThreadRef) => `${r.machineId}\u0000${r.threadId}`;
  const away = refs.filter((r) => {
    if (!links(service).local(team, r.machineId)) return true;
    const live = activities(service).live(team, r);
    if (live) out.set(key(r), live);
    return false;
  });
  if (away.length === 0) return out;
  let at: Map<string, Holder>;
  try {
    at = await service.db.transaction(team, (tx) => holders(tx, [...new Set(away.map((r) => r.machineId))]));
  } catch (error) {
    console.warn(`activity: ${away.length} threads' holders not found: ${failure(error)}`);
    return out;
  }
  const groups = new Map<string, ThreadRef[]>();
  for (const { machineId, threadId } of away) {
    const holder = at.get(machineId);
    if (!holder || holder.instanceId === service.instance.id) {
      // Nobody follows it (its machine is offline): known too, or `livesSoon` would wait for the others because of it.
      activities(service).answered(team, { machineId, threadId }, undefined);
      continue;
    }
    const group = groups.get(holder.address) ?? [];
    group.push({ machineId, threadId });
    groups.set(holder.address, group);
  }
  async function ask(address: string, batch: ThreadRef[]): Promise<void> {
    try {
      const single = batch.length === 1;
      const answer = await service.peer(address, LIVE_PATH, single ? { team, ref: batch[0] } : { team, refs: batch });
      if (!single && answer?.status === 400) {
        await Promise.all(batch.map((ref) => ask(address, [ref])));
        return;
      }
      if (!answer?.ok) return;
      const body = (await answer.json()) as { live?: LiveParts; lives?: (LiveParts | null)[] };
      batch.forEach((ref, index) => {
        const live = (single ? body.live : body.lives?.[index]) ?? undefined;
        activities(service).answered(team, ref, live);
        if (live) out.set(key(ref), live);
      });
    } catch (error) {
      console.warn(`activity: ${batch.length} threads not read from their holder: ${failure(error)}`);
    }
  }
  const reads: Promise<void>[] = [];
  for (const [address, group] of groups) {
    for (let start = 0; start < group.length; start += LIVE_BATCH) reads.push(ask(address, group.slice(start, start + LIVE_BATCH)));
  }
  await Promise.all(reads);
  return out;
}

/**
 * `livesOf` for what a person has open and asks again and again: a holder that hasn't answered in SOON_MS (its one
 * thread busy with other work) isn't waited for while all it was asked was answered in the last SAID_MS. Its answer
 * still comes, and is what the next read has at least.
 */
export async function livesSoon(service: Service, team: string, refs: readonly ThreadRef[]): Promise<Map<string, LiveParts>> {
  const asked = livesOf(service, team, refs);
  const late = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => late.resolve(undefined), SOON_MS);
  const soon = await Promise.race([asked, late.promise]);
  clearTimeout(timer);
  return soon ?? activities(service).saidOf(team, refs) ?? asked;
}

/** POST /leads/live, on the holder: live parts in request order, of the team asked for only. */
export async function onLive(request: Request, service: Service): Promise<Response> {
  const body = (await request.json().catch(() => undefined)) as { team?: unknown; ref?: { machineId?: unknown; threadId?: unknown }; refs?: unknown } | undefined;
  const team = body?.team;
  if (typeof team === "string" && Array.isArray(body?.refs)) {
    const refs = body.refs;
    if (!refs.length || refs.length > LIVE_BATCH || refs.some((ref) => typeof ref?.machineId !== "string" || typeof ref.threadId !== "string")) return Response.json({}, { status: 400 });
    return Response.json({ lives: refs.map((ref) => activities(service).live(team, ref)) });
  }
  const machineId = body?.ref?.machineId;
  const threadId = body?.ref?.threadId;
  if (typeof team !== "string" || typeof machineId !== "string" || typeof threadId !== "string") return Response.json({}, { status: 400 });
  const live = activities(service).live(team, { machineId, threadId });
  return Response.json(live ? { live } : {});
}

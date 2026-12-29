// Live view (the hub's hub/browser/live.ts): who watches which live screen, and their frames. A node sends a
// session's frames only while it is watched (`browser_watch` on, sent with each new watcher, off after the last),
// and answers each `on` with the session's newest frame. No frame is kept: each goes to the watchers as it comes.
//
// The hub holds one process; here the app watching a screen may be on one instance and the machine hosting it
// linked to another. What the hub keeps in memory, and what it is here:
// - The watches of each session: a row each in `browser_watches`, naming the instance (and its peer address) that
//   holds the app connection, refreshed with that instance's beat. The callback that sends a frame to the app stays
//   on that instance, with its socket.
// - A node's frame, handed to the session's watchers: the instance holding the machine's link reads where the
//   session is watched (a cache of a second) and sends the frame over the peer path `/browser/frame` to each of those
//   instances, at most one in flight to each, a newer frame replacing one that waits. A frame nobody watches turns
//   the session's watch off at its node, so a watcher whose instance died stops its stream.
// - The rewatch when a node links again: every instance tells the nodes of the sessions it watches `on` again with
//   its beat, so a node that linked to another instance, or missed an `off`'s undo, streams again within 5 s; one
//   whose link is new since the last beat is asked for the screen anew (`key`), the frames it sent while away lost.
//   A watch that starts while its node isn't linked (a deploy restarting its server) is kept the same way.
// - What a screen's performance panel is told of frames lost on the way (ScreenPerf's `link.skipped`): the hub's sender
//   counts those it skipped for its viewer, and here frames are also lost between instances (one replaced or past the
//   waiting H.264 on the peer path, one a watch can't take for want of a keyframe). Each such loss rides on the next
//   frame that goes (`skipped`), with the newest measures (`perf`) of the frames it lost, so the app's sender adds them
//   to its own: the panel never takes a frame lost here for one its viewer didn't draw.
// - Each frame's `link`, the machine link it came on (src/link/socket.ts): a node that links again (restarted, or the
//   next server that took a team's screens over) counts its frames from the start, so a watch orders frames by seq
//   only on one link, and takes a frame on another whatever its seq. The app does the same with the frames it shows.
// - The slowest watcher's budget (`kbps`): each watch's in its row; the slowest of a session's rows is told.
// - Whether the node sends H.264 (`video`): each watch's in its row (null for either, the Screens page's pictures),
//   told while every fresh row of the session decodes it, and told again when that changes. An H.264 frame can't be
//   skipped alone: on the peer path a few wait in order, and past those they count as lost for the watches they were
//   for, as one replaced in a connection's slot does (./app.ts); the node is asked for a keyframe, at most once per
//   KEY_EVERY a session.
// - `browser_control` calls waiting for the node's report: they read the session's row again on each of the team's
//   events (the node's report announces a change) and every half second.
// - Whether the node sends frames on the link at all (`relay`): each watch's `rtc` in its row, set while its frames
//   come on its app's peer (`browser_rtc`, ./app.ts); `relay: false` is told while every fresh row is on one.
// - Each live session's latest step from its node's heartbeat: rows of `browser_steps`.
import { randomUUID } from "node:crypto";
import type { BrowserAction, BrowserFrame, BrowserInput, BrowserSession, ProjectRef, ScreenPerf } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import { CAP_BROWSER, type ScreenStep } from "fleetd/shared/screens_wire";
import { allows, type Caller, isHuman, perInstance, requireRole, type Service, type Tx } from "../area.ts";
import { seen, sees } from "../hidden.ts";
import { forCaller } from "../seeing.ts";
import { noteTraffic } from "../plugs.ts";
import { seams } from "./seams.ts";
import { getOn, runnerSql, runsOn } from "./store.ts";

const INPUT_TOUCH_MS = 1_000;

/** A watched session's budget changes this little, or this soon after the last, go untold. */
const RETELL_SHARE = 0.2;
const RETELL_EVERY = 2_000;
/** How long where a session is watched is believed, on the machine's side. */
const ROUTE_MS = 1_000;
/** A watch row its instance hasn't refreshed for this long is no one's. */
const STALE_SECONDS = 15;
/** Between two `off`s for frames nobody watches. */
const OFF_EVERY = 2_000;
/** After a new watch, its `on` is said once more: the machine's side may have read where it is watched just before, and
 * the frame it sent for this watch gone elsewhere. */
const RETOUCH_MS = 1_200;
/** The most H.264 frames that wait in order for the peer path; one more is a loss (the node's screen lane's rule). */
const H264_WAITING = 3;
/** Where a watch saw no link for its machine: a link seen after it is one the node made anew. */
const NO_LINK = -1;
/** A key asked of the node again this soon after the last for the same screen goes untold: one is on its way. */
const KEY_EVERY = 250;

const watchFrame = (sessionId: string, on: boolean, kbps: number | undefined, video = false, key = false, relay = true) => ({
  t: "browser_watch" as const,
  sessionId,
  on,
  ...(kbps === undefined ? {} : { kbps }),
  ...(video ? { video: true } : {}),
  ...(key ? { key: true } : {}),
  ...(relay ? {} : { relay: false }),
});

const keyOf = (team: string, session: string) => `${team}/${session}`;

/** One watch of a session on this instance; `end()` ends it. */
export type Watch = {
  readonly id: string;
  readonly team: string;
  readonly session: string;
  readonly machine: string;
  /** The watch's link carries `kbps` (undefined: it keeps up). */
  budget(kbps: number | undefined): Promise<void>;
  /** A frame of its was dropped on the way (an H.264 one): the node sends a keyframe next. */
  key(): Promise<void>;
  /** Its frames come on a peer of the app's (`browser_rtc`) now, or through here again. */
  peer(on: boolean): Promise<void>;
  end(): Promise<void>;
};

/** A frame with the machine link it came on (the contracts' `link`). */
export type LinkedFrame = BrowserFrame & { link?: number };

/** A frame for a watch, and how many before it were lost on the way to it since the last (the panel's `skipped`). */
export type OnFrame = (frame: BrowserFrame, skipped: number) => void;

type Local = {
  id: string;
  team: string;
  session: string;
  machine: string;
  onFrame: OnFrame;
  /** Its machine isn't linked this moment (it, or the server it was linked to, restarting): told once a wait. */
  onWaiting: ((machine: string) => void) | undefined;
  /** Told it waits, and no frame since. */
  waiting: boolean;
  /** The last frame it took: its seq, on its link. */
  last: number | undefined;
  link: number | undefined;
  /** An H.264 frame for it was lost on the peer path: the next it takes is a keyframe or a JPEG. */
  needKey: boolean;
  /** Frames lost on the way to it, and their newest measures, not yet told: they go with the next it takes. */
  carry: Carry;
  ended: boolean;
};
/** Frames lost on the way, and the newest measures among them. */
type Carry = { skipped: number; perf: ScreenPerf | undefined };
type Target = { instance: string; address: string };
/** A frame for the peer path; `lost`: an H.264 frame before it was dropped there; `skipped`: the frames before it
 * dropped there since the last that went. */
type Forwarded = { frame: LinkedFrame; lost: boolean; skipped: number };

/** The newer of two measures, by the frame each was taken at. */
const newer = (a: ScreenPerf | undefined, b: ScreenPerf | undefined) => (a === undefined ? b : b === undefined || a.seq >= b.seq ? a : b);
/** `frame` with the newest measures of the frames lost before it. */
const withPerf = <F extends BrowserFrame>(frame: F, perf: ScreenPerf | undefined): F => {
  const p = newer(frame.perf, perf);
  return p === frame.perf ? frame : { ...frame, perf: p };
};
/** `to` goes in the place of `gone`, lost: its count and its measures go on with `to`. */
const fold = (to: Forwarded, gone: Forwarded): Forwarded => ({ ...to, frame: withPerf(to.frame, gone.frame.perf), skipped: to.skipped + gone.skipped + 1 });
/** `relay`: some fresh watch takes its frames through here, not on a peer of its app's. */
type Rows = { n: number; slowest: number | undefined; video: boolean; relay: boolean };

export class Live {
  private readonly watches = new Map<string, Local>();
  /** Where each session is watched, as last read on this instance (the machine's side). */
  private readonly routes = new Map<string, { at: number; to: Target[] }>();
  /** What this instance last told each session's node of its budget. */
  private readonly told = new Map<string, { kbps: number | undefined; at: number }>();
  /** Whether this instance last told each session's node to send H.264. */
  private readonly videos = new Map<string, boolean>();
  /** Whether this instance last told each session's node to send its frames on the link (not only to its peers). */
  private readonly relays = new Map<string, boolean>();
  /** The link of each watched session's machine, as this instance last saw it: a new one at a beat is a relink. */
  private readonly links = new Map<string, number>();
  /** When this instance last asked each session's node for a keyframe. */
  private readonly keyed = new Map<string, number>();
  private readonly offAt = new Map<string, number>();
  /** Frames on their way to another instance: one in flight per address and session, the next waiting in order. */
  private readonly outbox = new Map<string, { waiting: Forwarded[] }>();
  /** The addresses and sessions of the outbox that lost an H.264 frame: the next frame to wait there says so. */
  private readonly lost = new Set<string>();
  /** The team's `browser_control` calls waiting for an event. */
  private readonly rings = new Map<string, Set<() => void>>();
  /** Machines whose last heartbeat named no step: the next empty one writes nothing. */
  private readonly quiet = new Set<string>();
  private readonly touches = new Map<string, Promise<void>>();

  constructor(private readonly service: Service) {}

  private get me(): string {
    return this.service.instance.id;
  }

  private send(team: string, machine: string, frame: Parameters<ReturnType<typeof seams>["machines"]["send"]>[2]): Promise<boolean> {
    return seams(this.service).machines.send(team, machine, frame).catch(() => false);
  }

  private async linkOf(tx: Tx, machine: string): Promise<number | undefined> {
    return (await seams(this.service).machines.link(tx, machine))?.linkId;
  }

  /** The fresh watches of a session: how many, the slowest budget, and whether some decodes H.264 and none can't. */
  private async rows(tx: Tx, session: string): Promise<Rows> {
    const [row] = await tx<{ n: string; slowest: number | null; video: boolean; relay: boolean | null }[]>`
      select count(*) as n, min(kbps) as slowest, coalesce(bool_or(video), false) and not coalesce(bool_or(not video), false) as video,
        bool_or(not rtc) as relay
      from browser_watches where session_id = ${session} and seen_at > now() - make_interval(secs => ${STALE_SECONDS})`;
    return { n: Number(row?.n ?? 0), slowest: row?.slowest ?? undefined, video: row?.video === true, relay: row?.relay !== false };
  }

  /**
   * Starts watching `session` on `machine`: its node starts sending frames, and sends the screen anew for this one (as
   * a JPEG). `video`: the watch decodes H.264 (undefined: either); the node sends it only while every watch does.
   */
  async watch(team: string, session: string, machine: string, onFrame: OnFrame, video?: boolean, onWaiting?: (machine: string) => void): Promise<Watch> {
    const local: Local = {
      id: randomUUID(),
      team,
      session,
      machine,
      onFrame,
      onWaiting,
      waiting: false,
      last: undefined,
      link: undefined,
      needKey: false,
      carry: { skipped: 0, perf: undefined },
      ended: false,
    };
    const rows = await this.service.db.transaction(team, async (tx) => {
      await tx`insert into browser_watches (watch_id, session_id, machine_id, instance_id, address, video)
        values (${local.id}, ${session}, ${machine}, ${this.me}, ${this.service.instance.peerAddress}, ${video ?? null})`;
      return { ...(await this.rows(tx, session)), link: await this.linkOf(tx, machine) };
    });
    this.watches.set(local.id, local);
    const key = keyOf(team, session);
    if (!this.links.has(key)) this.links.set(key, rows.link ?? NO_LINK);
    const told = this.told.get(key)?.kbps ?? rows.slowest;
    this.videos.set(key, rows.video);
    this.relays.set(key, rows.relay);
    // A new watch asks for the screen anew (`key`, a JPEG and, with H.264, a keyframe next): a node watched already
    // sends it again only when asked, never for a repeated `on` (a beat, a retell). So does the second `on` while no
    // frame has reached this watch.
    await this.send(team, machine, watchFrame(session, true, told, rows.video, true, rows.relay));
    if (rows.link === undefined) this.waits(team, session, machine);
    setTimeout(() => {
      if (local.ended) return;
      void this.send(team, machine, watchFrame(session, true, this.told.get(key)?.kbps ?? told, this.videos.get(key), local.last === undefined, this.relays.get(key)));
    }, RETOUCH_MS);
    return {
      id: local.id,
      team,
      session,
      machine,
      budget: (kbps) => this.budget(local, kbps),
      key: () => this.key(team, machine, session),
      peer: (on) => this.peer(local, on),
      end: () => this.unwatch(local),
    };
  }

  private async budget(w: Local, kbps: number | undefined): Promise<void> {
    if (w.ended) return;
    const rows = await this.service.db.transaction(w.team, async (tx) => {
      await tx`update browser_watches set kbps = ${kbps ?? null} where watch_id = ${w.id}`;
      return await this.rows(tx, w.session);
    });
    await this.retell(w, rows, false);
  }

  /** The watch's frames come on its app's peer now (`on`), or through here again: the node sends them on the link only
   * while some watch takes them through here (`relay`). */
  private async peer(w: Local, on: boolean): Promise<void> {
    if (w.ended) return;
    const rows = await this.service.db.transaction(w.team, async (tx) => {
      await tx`update browser_watches set rtc = ${on} where watch_id = ${w.id}`;
      return await this.rows(tx, w.session);
    });
    await this.retell(w, rows, true);
  }

  /** Tells the node the session's budget when it moved enough, and whether it sends H.264 whenever that changed. */
  private async retell(w: Local, rows: Rows, force: boolean): Promise<void> {
    const key = keyOf(w.team, w.session);
    const was = this.told.get(key);
    const next = rows.slowest;
    const now = performance.now();
    const moved = was?.kbps !== undefined && next !== undefined ? Math.abs(was.kbps - next) > was.kbps * RETELL_SHARE : was?.kbps !== next;
    const soon = was !== undefined && now - was.at < RETELL_EVERY;
    const flipped = rows.video !== (this.videos.get(key) ?? false) || rows.relay !== (this.relays.get(key) ?? true);
    if (!flipped && (!moved || (soon && !force))) return;
    if (moved) this.told.set(key, { kbps: next, at: now });
    this.videos.set(key, rows.video);
    this.relays.set(key, rows.relay);
    await this.send(w.team, w.machine, watchFrame(w.session, true, moved ? next : was?.kbps, rows.video, false, rows.relay));
  }

  /** A watch lost an H.264 frame: the node sends a keyframe next, asked once per KEY_EVERY while it sends H.264. */
  private async key(team: string, machine: string, session: string): Promise<void> {
    const key = keyOf(team, session);
    const now = performance.now();
    const last = this.keyed.get(key);
    if (last !== undefined && now - last < KEY_EVERY) return;
    this.keyed.set(key, now);
    if (this.keyed.size >= 10_000) this.keyed.clear();
    // Read fresh: a key ask says `video` too, and must not switch on H.264 for a watch that came since and can't.
    const rows = await this.service.db.transaction(team, (tx) => this.rows(tx, session));
    if (rows.n === 0 || !rows.video) return;
    this.videos.set(key, true);
    this.relays.set(key, rows.relay);
    await this.send(team, machine, watchFrame(session, true, this.told.get(key)?.kbps ?? rows.slowest, true, true, rows.relay));
  }

  private async unwatch(w: Local): Promise<void> {
    if (w.ended) return;
    w.ended = true;
    this.watches.delete(w.id);
    const rows = await this.service.db.transaction(w.team, async (tx) => {
      await tx`delete from browser_watches where watch_id = ${w.id}`;
      return await this.rows(tx, w.session);
    });
    // Its say in the budget, and in whether the node sends H.264, goes: the next slowest's is told (and the switch, the
    // one watch that couldn't decode it gone, or the last that could), or the watch ends with the last.
    if (rows.n > 0) return await this.retell(w, rows, true);
    const key = keyOf(w.team, w.session);
    this.told.delete(key);
    this.videos.delete(key);
    this.relays.delete(key);
    this.keyed.delete(key);
    this.links.delete(key);
    await this.send(w.team, w.machine, watchFrame(w.session, false, undefined));
  }

  /** Each of this instance's watches of `session` hears that its machine isn't linked, once until a frame comes. */
  private waits(team: string, session: string, machine: string): void {
    for (const w of this.watches.values()) {
      if (w.team !== team || w.session !== session || w.waiting) continue;
      w.waiting = true;
      w.onWaiting?.(machine);
    }
  }

  // ── Frames ─────────────────────────────────────────────────────────────────────────────────────────────────

  /** A frame from a machine linked here: to the instances where its session is watched. */
  async frame(team: string, machine: string, frame: LinkedFrame): Promise<void> {
    const key = keyOf(team, frame.sessionId);
    let route = this.routes.get(key);
    if (!route || route.to.length === 0 || performance.now() - route.at > ROUTE_MS) {
      const to = await this.service.db.one(team, (tx) => tx<Target[]>`
        select distinct instance_id as instance, address from browser_watches
        where session_id = ${frame.sessionId} and machine_id = ${machine} and seen_at > now() - make_interval(secs => ${STALE_SECONDS})`);
      route = { at: performance.now(), to };
      if (this.routes.size >= 10_000) this.routes.clear();
      this.routes.set(key, route);
    }
    if (route.to.length === 0) return await this.nobody(team, machine, frame.sessionId);
    for (const target of route.to) {
      if (target.instance === this.me) this.deliver(team, machine, frame);
      else this.forward(target.address, team, machine, frame);
    }
  }

  /** Frames that reach no watcher: the node is told to stop, at most every OFF_EVERY. */
  private async nobody(team: string, machine: string, session: string): Promise<void> {
    const key = keyOf(team, session);
    const now = performance.now();
    if (now - (this.offAt.get(key) ?? Number.NEGATIVE_INFINITY) < OFF_EVERY) return;
    this.offAt.set(key, now);
    if (this.offAt.size >= 10_000) this.offAt.clear();
    await this.service.db.one(team, (tx) => tx`
      delete from browser_watches where session_id = ${session} and seen_at <= now() - make_interval(secs => ${STALE_SECONDS})`);
    await this.send(team, machine, watchFrame(session, false, undefined));
  }

  private forward(address: string, team: string, machine: string, frame: LinkedFrame): void {
    const key = `${address} ${keyOf(team, frame.sessionId)}`;
    const box = this.outbox.get(key);
    if (box) {
      // A whole picture (a JPEG or a keyframe) replaces whatever waits. H.264 frames wait in order, the ones after a
      // frame made from it; past H264_WAITING one is lost to the watches there, which wait for the keyframe asked for.
      // Each frame dropped here is counted on the one that goes in its place (`fold`).
      const next = (): Forwarded => ({ frame, lost: this.lost.delete(key), skipped: 0 });
      if (frame.h264B64 === undefined || frame.key) box.waiting = [box.waiting.reduce(fold, next())];
      else if (box.waiting.length < H264_WAITING) box.waiting.push(next());
      else {
        if (this.lost.size >= 10_000) this.lost.clear();
        this.lost.add(key);
        box.waiting[box.waiting.length - 1] = fold(box.waiting.at(-1)!, { frame, lost: true, skipped: 0 });
        void this.key(team, machine, frame.sessionId).catch(() => {});
      }
      return;
    }
    const mine: { waiting: Forwarded[] } = { waiting: [] };
    this.outbox.set(key, mine);
    void (async () => {
      let next: Forwarded | undefined = { frame, lost: this.lost.delete(key), skipped: 0 };
      while (next) {
        const payload = {
          team,
          machine,
          frame: next.frame,
          ...(next.lost ? { lost: true } : {}),
          ...(next.skipped > 0 ? { skipped: next.skipped } : {}),
        };
        noteTraffic(this.service, "screens", (next.frame.jpegB64?.length ?? next.frame.h264B64?.length ?? 0) + 128);
        const answer = await this.service.peer(address, "/browser/frame", payload);
        if (!answer?.ok) this.routes.delete(keyOf(team, frame.sessionId));
        next = mine.waiting.shift();
      }
      this.outbox.delete(key);
    })();
  }

  /**
   * A frame for this instance's watches of its session, from the machine they watch. `lost`: an H.264 frame before it
   * didn't come, so a watch takes none made from it, only a keyframe or a JPEG; `skipped`: frames before it lost on the
   * peer path. How many took it.
   */
  deliver(team: string, machine: string, frame: LinkedFrame, lost = false, skipped = 0): number {
    let n = 0;
    const h264 = frame.h264B64 !== undefined;
    for (const w of this.watches.values()) {
      if (w.team !== team || w.session !== frame.sessionId || w.machine !== machine) continue;
      // An older frame that crossed a newer one on the way: the newer one is shown. One on another link is a node
      // that linked again, counting from the start: taken.
      // The node's repeat of the frame it has (for another `on`) is no frame lost; an older one is.
      const lose = () => {
        w.carry = { skipped: w.carry.skipped + 1, perf: newer(frame.perf, w.carry.perf) };
      };
      w.carry.skipped += skipped;
      if (w.last !== undefined && w.link === frame.link && frame.seq <= w.last) {
        if (frame.seq < w.last) lose();
        continue;
      }
      w.last = frame.seq;
      w.link = frame.link;
      w.waiting = false;
      if (lost) w.needKey = true;
      if (!h264 || frame.key) w.needKey = false;
      if (w.needKey) {
        lose();
        continue;
      }
      n += 1;
      const carry = w.carry;
      w.carry = { skipped: 0, perf: undefined };
      w.onFrame(withPerf(frame, carry.perf), carry.skipped);
    }
    return n;
  }

  // ── The beat ───────────────────────────────────────────────────────────────────────────────────────────────

  /** Refreshes this instance's watch rows, and tells each watched session's node again that it is watched. */
  async beat(): Promise<void> {
    const teams = new Map<string, Map<string, Local>>();
    for (const w of this.watches.values()) {
      const sessions = teams.get(w.team) ?? new Map<string, Local>();
      sessions.set(w.session, w);
      teams.set(w.team, sessions);
    }
    for (const [team, sessions] of teams) {
      const ids = [...sessions.keys()];
      const { videos, links } = await this.service.db.transaction(team, async (tx) => {
        await tx`update browser_watches set seen_at = now() where instance_id = ${this.me}`;
        const videos = await tx<{ session_id: string; video: boolean; relay: boolean | null }[]>`
          select session_id, coalesce(bool_or(video), false) and not coalesce(bool_or(not video), false) as video, bool_or(not rtc) as relay
          from browser_watches
          where session_id = any (string_to_array(${ids.join(",")}, ',')) and seen_at > now() - make_interval(secs => ${STALE_SECONDS}) group by session_id`;
        const links = new Map<string, number | undefined>();
        for (const w of sessions.values()) if (!links.has(w.machine)) links.set(w.machine, await this.linkOf(tx, w.machine));
        return { videos, links };
      });
      for (const w of sessions.values()) {
        const key = keyOf(team, w.session);
        const row = videos.find((v) => v.session_id === w.session);
        const video = row?.video === true;
        const relay = row?.relay !== false;
        // The node linked again since: what it sent while away is lost, and the screen comes anew.
        const link = links.get(w.machine);
        // A link after none counts too: after a crash, the node may still hold its watcher from before and send
        // nothing more for a repeated `on`, so a still screen would stay blank.
        const was = this.links.get(key);
        const relinked = link !== undefined && was !== undefined && was !== link;
        this.links.set(key, link ?? NO_LINK);
        if (link === undefined) this.waits(team, w.session, w.machine);
        this.videos.set(key, video);
        this.relays.set(key, relay);
        await this.send(team, w.machine, watchFrame(w.session, true, this.told.get(key)?.kbps, video, relinked, relay));
      }
    }
  }

  touchInput(team: string, session: string, now: number): void {
    const key = keyOf(team, session);
    if (this.touches.has(key)) return;
    const touch = forCaller(() =>
      this.service.db.transaction(team, async (tx) => {
        await tx`update session_places set input_ms = greatest(input_ms, ${now}) where session_id = ${session} and person_id is not null and ended_ms is null`;
        await tx`update browser_sessions set person_ms = greatest(person_ms, ${now}) where session_id = ${session} and state = 'live' and data ->> 'control' = 'human'`;
      }),
    )
      .catch(() => console.warn("could not record screen activity"))
      .finally(() => this.touches.delete(key));
    this.touches.set(key, touch);
  }

  /** The instance stops: its watches end, the apps watch again from where they reconnect. */
  async drain(): Promise<void> {
    await Promise.all([...this.watches.values()].map((w) => this.unwatch(w).catch(() => {})));
    await Promise.all(this.touches.values());
  }

  // ── Waiting for the node ───────────────────────────────────────────────────────────────────────────────────

  /** The team has new events: every wait of its reads again. */
  ring(team: string | undefined): void {
    for (const [t, fns] of this.rings) if (team === undefined || t === team) for (const fn of fns) fn();
  }

  /** `read` again on each of the team's events and every half second, until it answers or `ms` runs out. */
  async until<T>(team: string, ms: number, read: () => Promise<T | undefined>): Promise<T | undefined> {
    const deadline = performance.now() + ms;
    for (;;) {
      let wake: () => void = () => {};
      const rung = new Promise<void>((resolve) => (wake = resolve));
      const set = this.rings.get(team) ?? new Set();
      set.add(wake);
      this.rings.set(team, set);
      try {
        const found = await read();
        if (found !== undefined) return found;
        const left = deadline - performance.now();
        if (left <= 0) return undefined;
        await Promise.race([rung, Bun.sleep(Math.min(left, 500))]);
      } finally {
        set.delete(wake);
        if (set.size === 0 && this.rings.get(team) === set) this.rings.delete(team);
      }
    }
  }

  // ── Steps ──────────────────────────────────────────────────────────────────────────────────────────────────

  /** A node's heartbeat named the latest step of each session live there: in place of all it said before. */
  async stepsReported(team: string, machine: string, steps: ScreenStep[]): Promise<void> {
    const key = keyOf(team, machine);
    if (steps.length === 0 && this.quiet.has(key)) return;
    await this.service.db.transaction(team, async (tx) => {
      await tx`delete from browser_steps where machine_id = ${machine}`;
      for (const s of steps) {
        await tx`insert into browser_steps (session_id, machine_id, step) values (${s.sessionId}, ${machine}, ${s.step}::jsonb)
          on conflict (team_id, session_id) do update set machine_id = excluded.machine_id, step = excluded.step`;
      }
    });
    if (steps.length === 0) this.quiet.add(key);
    else this.quiet.delete(key);
  }
}

/** This instance's live view. */
export const live = perInstance((service) => new Live(service));

/** A live session's latest step, as its machine's heartbeat said it. */
export async function stepOf(tx: Tx, session: string): Promise<BrowserAction | undefined> {
  const [row] = await tx<{ step: BrowserAction }[]>`select step from browser_steps where session_id = ${session}`;
  return row?.step;
}

export const noSession = (id: string) => new ToolError("not_found", `No screen ${id}.`, "Call browser_sessions for the bot's screens.");

/** Whether the machine's node is linked and can do `cap`. */
export async function can(service: Service, tx: Tx, machine: string, cap: string): Promise<boolean> {
  return (await seams(service).machines.link(tx, machine))?.capabilities.includes(cap) ?? false;
}

/** The bot of a live session and the machine it runs on, for the app's `browser_watch`: any key that can read its project's machine, of someone who sees the bot. */
export async function watchable(service: Service, team: string, caller: Caller, id: string): Promise<{ bot: ProjectRef; machine: string }> {
  return await service.db.transaction(team, async (tx) => {
    const s = await getOn(tx, id);
    if (!s || !allows(caller, "read", s.projectRef.machineId) || !(await sees(tx, s.projectRef))) throw noSession(id);
    if (s.state !== "live") throw new ToolError("invalid", `Screen ${id} is ${s.state}: replay its recording instead.`, "Read its files with browser_recording_get.");
    const machine = await runsOn(tx, s);
    // Refused only by a node too old for live view. One not linked this moment (the server it was linked to restarting,
    // or another taking over from it) is watched all the same: the beat tells it once it links again. An app whose watch
    // was refused then would wait for its next reconnect, frozen meanwhile.
    const link = await seams(service).machines.link(tx, machine);
    if (link && !link.capabilities.includes(CAP_BROWSER)) throw new ToolError("machine_offline", `${machine}'s node is too old for live view.`, "Update fleetd on that machine.");
    return { bot: s.projectRef, machine };
  });
}

/** The app's `browser_input`: a person's device with operate on the machine, on a session they took over. */
export async function input(service: Service, team: string, caller: Caller, id: string, input: BrowserInput): Promise<void> {
  const [row] = await service.db.one(team, (tx) => tx<{ data: BrowserSession; runner: string | null; person_ms: string | null }[]>`
    select data, ${runnerSql(tx, id)} as runner, person_ms from browser_sessions
    where session_id = ${id} and ${seen(tx, tx`(data -> 'projectRef' ->> 'machineId')`, tx`(data -> 'projectRef' ->> 'projectId')`)}`);
  const machine = row?.data.projectRef.machineId;
  if (!row || !machine || !allows(caller, "read", machine)) throw noSession(id);
  if (!isHuman(caller)) throw new ToolError("forbidden", "Only a person's device drives a screen.", "Use the fleetd app, on a computer or a phone.");
  requireRole(caller, "operate", machine);
  if (row.data.state !== "live" || row.data.control !== "human") {
    throw new ToolError("invalid", `Screen ${id} isn't yours to drive: its agent has control.`, "Take it over first with browser_control control human.");
  }
  const now = service.clock.now();
  if (row.person_ms === null || now - Number(row.person_ms) >= INPUT_TOUCH_MS) live(service).touchInput(team, id, now);
  const runner = row.runner ?? machine;
  if (!(await seams(service).machines.send(team, runner, { t: "browser_input", sessionId: id, input }))) {
    throw new ToolError("machine_offline", `${runner}'s node isn't connected.`);
  }
}

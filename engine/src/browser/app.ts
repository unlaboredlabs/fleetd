// The /app messages of live screens (the hub's hub/browser/app.ts): `browser_watch` (a new watch replaces the running
// one; none stops it; the same again with another `rtc` only moves it on or off its peer), `browser_frame_ack`,
// `browser_input`, `browser_rtc` and `screen_thumbs`, and the `browser_frame`s and `screen_thumb`s they bring. An
// acking watch's frames go through fleetd's FrameSender (hub/browser/flow.ts), as the hub paces its socket: its window
// follows the acks' round trip, H.264 waits in order and a whole picture replaces any that waits. One that doesn't ack
// gets the newest frame each time, an H.264 one replaced unsent dropping the stream until the keyframe the node is
// asked for.
//
// The screen's measures (ScreenPerf, on at most a frame a second: the performance panel's) go, as the hub sends them,
// on the next frame to an acking watch, with that watch's link's from its sender; the frames lost before reaching it
// (between instances, ./live.ts) are added to those its sender skipped. One that doesn't ack gets them as they came.
//
// A `browser_rtc` offer goes on to the screen's machine and its answer back: the frames and input then go peer to peer
// (from a screen on fleetd's computers, straight from there), and a watch on its app's peer gets none here.
// The node knows each peer by an id of this instance's, so its answer, which reaches the instance holding the
// machine's link, comes back here over the peer path (`rtcReport`).
//
// A bot limited to chosen people is shown to no one else: a watch, an input or an offer for its screen is refused as one
// that isn't there. Each frame and picture asks again whether its socket's person sees the bot, and the beat ends the
// watches and peers of one who no longer does.
//
// All of it is the app socket's own and stays on the instance that holds it, as the socket does. A connection whose
// socket closed is found when a frame to it doesn't go, or at the beat, when its `connections` row is gone.
//
// The Screens page's pictures (the hub's thumbs.ts) are made the same way, per instance, for the app sockets on it
// that show the page: every THUMB_EVERY_SECS a short watch of each of the team's live screens, its node's answer made
// small. They are a cache of this instance's, made again at the next round. A machine is untrusted: its frame is
// weighed by its length and its header before it is decoded, decoded with a pixel cap, and one at a time on the
// instance, whichever team's round asks.
import type { BrowserFrame, BrowserInput, LinkPerf, ProjectRef, ScreenPerf, ScreenThumb } from "fleetd/contracts";
import { FrameSender } from "fleetd/hub/browser/flow";
import { CAP_BROWSER_RTC } from "fleetd/shared/node_link";
import type { BrowserRtcReport } from "fleetd/shared/screens_wire";
import { Turns } from "fleetd/hub/intake/preview";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { CAP_BROWSER, THUMB_EVERY_SECS, THUMB_SIDE } from "fleetd/shared/screens_wire";
import { type From, listed, type Sees, seesOf } from "../app/sees.ts";
import { allows, type AppHandler, type Caller, isHuman, perInstance, type Service } from "../area.ts";
import { sees } from "../hidden.ts";
import { getKey } from "../keys/index.ts";
import { machine } from "../link/area.ts";
import { bySystem, viewing } from "../viewer.ts";
import { can, input, type LinkedFrame, live, noSession, watchable, type Watch } from "./live.ts";
import { seams } from "./seams.ts";
import { getOn, liveSessions, runsOn } from "./store.ts";

type Outgoing = { frame: BrowserFrame & { t: "browser_frame" }; seq: number; bytes: number; h264: boolean };
/** An app's screen peer, by its own id: the id its node knows it by, the machine, the session and its bot, whether it may drive. */
type Held = { id: string; machine: string; session: string; input: boolean; bot: ProjectRef };

/** An app connection holds this many peers at most: its windows' screens, and one being replaced. */
export const MAX_APP_PEERS = 4;

const everyScreen = bySystem("one round of screens' pictures for every socket on the page, each sent those it sees");

const everyClose = bySystem("a machine is told of its closed screen peers whoever sees its bot");

/** How long a round waits for a screen's frame before it gives that screen up until the next. */
const FRAME_WAIT = 5_000;
/** The pictures' JPEG quality. */
const QUALITY = 70;

/** One app connection's live screens, on the instance holding its socket. */
class Connection {
  watch: Watch | undefined;
  /** The bot whose screen it watches. */
  bot: ProjectRef | undefined;
  /** Bumped by each watch: a frame of one replaced since is dropped. */
  generation = 0;
  /** What the running watch asked: the same again with another `rtc` only moves it on or off its peer. */
  asked: { session: string; acks: boolean; fps: number | undefined; video: boolean } | undefined;
  /** The acking watch's frames, paced to its acks (fleetd's FrameSender, as the hub paces its socket). */
  frames: FrameSender<BrowserFrame & { t: "browser_frame" }> | undefined;
  /** The screen's newest measures not sent yet, and the frames lost before its sender since they last went: they go,
   * with the link's own, on the next frame that does. */
  perf: ScreenPerf | undefined;
  lostBefore = 0;
  /** The newest frame the watch had, by its link and seq: a node's repeat of it for another `on` doesn't go twice. */
  last: { link: number | undefined; seq: number } | undefined;
  /** The app's screen peers, by its own id. */
  readonly peers = new Map<string, Held>();
  /** The app's peer the watch's frames come on (`browser_watch`'s `rtc`): none go here meanwhile. */
  rtc: string | undefined;
  slot: Outgoing | undefined;
  thumbs = false;
  /** The last reason a person's input was refused, logged once until it changes. */
  inputRefused: string | undefined;
  /** An H.264 frame went unsent: the next to go is a keyframe or a JPEG. */
  needKey = false;

  constructor(
    readonly team: string,
    readonly caller: Caller,
    /** Whether its person sees a bot, at that moment. */
    readonly sees: Sees,
    readonly connection: string,
    private sender: From["send"],
    private readonly gone: () => void,
  ) {}

  /** Sends a frame; a socket that closed ends everything of the connection here. */
  send(frame: unknown): void {
    if ((this.sender(frame) as unknown) === false) this.gone();
  }

  async stopWatch(): Promise<void> {
    const w = this.watch;
    this.watch = undefined;
    this.bot = undefined;
    this.asked = undefined;
    this.rtc = undefined;
    this.generation += 1;
    this.frames?.end();
    this.frames = undefined;
    this.perf = undefined;
    this.lostBefore = 0;
    this.last = undefined;
    this.slot = undefined;
    this.needKey = false;
    await w?.end();
  }

  /** Sends the waiting frame: an app that doesn't ack gets each newest one as it comes. */
  pump(): void {
    if (!this.slot) return;
    const frame = this.slot;
    this.slot = undefined;
    this.send(frame.frame);
  }

  /** The watch's frames come through here again, from a whole picture. */
  offPeer(): void {
    this.rtc = undefined;
    if (!this.watch) return;
    void this.watch.peer(false).catch(() => {});
    if (this.frames) this.frames.needKey = true;
    void this.watch.key().catch(() => {});
  }
}

/** A picture, with the project its screen is for: who may see it. */
type Picture = { projectRef: ProjectRef; thumb: ScreenThumb };

/** This instance's app connections that sent a live-screen message, and the pictures it made for them. */
class Screens {
  readonly connections = new Map<string, Connection>();
  /** Each team's pictures, by session. */
  readonly pictures = new Map<string, Map<string, Picture>>();
  /** When each team's last round started, and whether one runs. */
  readonly rounds = new Map<string, { at: number; running: boolean }>();

  constructor(private readonly service: Service) {}

  connection(from: From): Connection {
    let c = this.connections.get(from.connection);
    if (!c) {
      c = new Connection(from.team, from.caller, seesOf(from), from.connection, from.send, () => void this.end(from.connection));
      this.connections.set(from.connection, c);
    }
    return c;
  }

  async end(connection: string): Promise<void> {
    const c = this.connections.get(connection);
    if (!c) return;
    this.connections.delete(connection);
    c.thumbs = false;
    for (const peer of [...c.peers.keys()]) await this.closePeer(c, peer);
    await c.stopWatch();
  }

  // ── Screen peers ─────────────────────────────────────────────────────────────────────────────────────────────

  /** The app peers this instance passed on, by the id their nodes know them by. */
  private readonly peerIds = new Map<string, { connection: string; peer: string }>();
  private peers = 0;

  /** The id a node knows an app's peer by: this instance's, so its node's answer finds its way back. */
  peerId(c: Connection, peer: string): string {
    const id = `${this.service.instance.id}.${++this.peers}`;
    this.peerIds.set(id, { connection: c.connection, peer });
    return id;
  }

  /** Closes the app's peer `peer`: its node is told, and the watch it carried takes its frames here again. */
  async closePeer(c: Connection, peer: string): Promise<void> {
    const held = c.peers.get(peer);
    if (!held) return;
    c.peers.delete(peer);
    this.peerIds.delete(held.id);
    if (c.rtc === peer) c.offPeer();
    await this.sayClosed(c.team, held);
  }

  /** The closed peers whose machine wasn't told yet, by the id it knows them by. */
  private readonly unsaid = new Map<string, { team: string; held: Held }>();

  private async sayClosed(team: string, held: Held): Promise<void> {
    const said = await seams(this.service)
      .machines.send(team, held.machine, { t: "browser_rtc", sessionId: held.session, peer: held.id } as never)
      .catch(() => false);
    if (said) this.unsaid.delete(held.id);
    else this.unsaid.set(held.id, { team, held });
  }

  /**
   * Tells the machines again that weren't told a peer closed, until each takes it, or was removed or marked offline.
   * What a session's row says is no word on its peers: it may say lost while the machine still sends. A machine that
   * linked again takes the close over its new link, as nothing to do if it ended the peer itself. One that seems not
   * linked may only be on an instance whose beat is late: it is told again until it is marked offline.
   */
  private async sayUnsaid(): Promise<void> {
    await Promise.all(
      [...this.unsaid].map(async ([id, { team, held }]) => {
        await this.sayClosed(team, held);
        if (!this.unsaid.has(id)) return;
        const at = await viewing(everyClose, () => this.service.db.transaction(team, (tx) => machine(tx, held.machine)));
        if (!at || at.status === "offline") this.unsaid.delete(id);
      }),
    ).catch((e) => console.warn(`a closed screen peer's machine not told yet: ${(e as Error).message}`));
  }

  /** Closes a peer its app may no longer have, and says so. Unless its person still reads the screen (`reads`), its watch ends too: the frames don't come back through here. */
  private async takePeer(c: Connection, peer: string, held: Held, reads: boolean): Promise<void> {
    if (!reads && c.asked?.session === held.session) await c.stopWatch();
    await this.closePeer(c, peer);
    c.send({ t: "browser_rtc", session: held.session, peer, error: "Your access to this screen changed." });
  }

  /** A node's `browser_rtc` for a peer this instance passed on: its answer, or its end, to the app. Only from the very
   * machine the offer went to, of the app's own team: machine ids are each team's, so another team's machine of the
   * same name is no one's here. */
  report(team: string, machine: string, r: BrowserRtcReport): void {
    const at = this.peerIds.get(r.peer);
    const c = at && this.connections.get(at.connection);
    const held = c?.peers.get(at!.peer);
    if (!at || !c || !held || c.team !== team || held.machine !== machine) return;
    // Its person was taken off the bot since the offer: the answer would start the connection.
    if (!c.sees(held.bot)) return void this.takePeer(c, at.peer, held, false).catch((e) => console.warn(`a screen peer not closed: ${(e as Error).message}`));
    if (r.answer !== undefined) c.send({ t: "browser_rtc", session: held.session, peer: at.peer, answer: r.answer });
    if (r.closed || r.error !== undefined) {
      c.peers.delete(at.peer);
      this.peerIds.delete(r.peer);
      if (c.rtc === at.peer) c.offPeer();
      c.send({ t: "browser_rtc", session: held.session, peer: at.peer, error: r.error ?? "The peer closed." });
    }
  }


  /** Ends the connections whose socket is gone, and starts each team's round of pictures that is due. */
  async beat(): Promise<void> {
    await this.sayUnsaid();
    const byTeam = new Map<string, Connection[]>();
    for (const c of this.connections.values()) byTeam.set(c.team, [...(byTeam.get(c.team) ?? []), c]);
    for (const [team, conns] of byTeam) {
      const ids = conns.map((c) => c.connection);
      const listed = new Set(
        (await this.service.db.one(team, (tx) => tx<{ connection_id: string }[]>`select connection_id from connections where connection_id = any (string_to_array(${ids.join(",")}, ',')::uuid[])`)).map((r) => r.connection_id),
      );
      for (const c of conns) if (!listed.has(c.connection)) await this.end(c.connection);
      if (conns.some((c) => c.thumbs && listed.has(c.connection))) this.due(team);
      await this.recheck(team, conns);
    }
  }

  /** Ends the watches of a bot their person no longer sees, and closes the peers whose key no longer reads their screen, or no longer drives one it was let drive (the hub's `recheckPeers`). */
  private async recheck(team: string, conns: Connection[]): Promise<void> {
    for (const c of conns) {
      if (c.bot && !c.sees(c.bot)) await c.stopWatch();
      if (c.peers.size === 0) continue;
      const key = await this.service.db.transaction(team, (tx) => getKey(tx, c.caller.keyId));
      const now = key && !key.revokedAt ? key : undefined;
      for (const [peer, held] of [...c.peers]) {
        const read = now !== undefined && c.sees(held.bot) && allows(now, "read", held.bot.machineId);
        if (read && (!held.input || (isHuman(now) && allows(now, "operate", held.bot.machineId)))) continue;
        await this.takePeer(c, peer, held, read);
      }
    }
  }

  /** A round of the team's pictures, unless one ran within THUMB_EVERY_SECS or still runs. */
  due(team: string, now = performance.now()): void {
    const last = this.rounds.get(team);
    if (last && (last.running || now - last.at < THUMB_EVERY_SECS * 1000)) return;
    const state = { at: now, running: true };
    this.rounds.set(team, state);
    // One round for all who show the page, whoever turned it on.
    void viewing(everyScreen, () => round(this.service, team))
      .catch((e) => console.warn(`screens' pictures not taken: ${(e as Error).message}`))
      .finally(() => (state.running = false));
  }

  keep(team: string, p: Picture): void {
    const kept = this.pictures.get(team) ?? new Map<string, Picture>();
    kept.set(p.thumb.sessionId, p);
    this.pictures.set(team, kept);
    void this.show(team, [p]);
  }

  /**
   * Sends `pictures` to the team's connections showing the page, each only what its key and its person may see. It
   * never rejects: a viewer whose read fails (the database away a moment) gets this round's pictures at the next.
   */
  async show(team: string, pictures: Picture[], only?: Connection): Promise<void> {
    try {
      const viewers = only ? [only] : [...this.connections.values()].filter((c) => c.team === team && c.thumbs);
      for (const c of viewers) {
        try {
          for (const p of pictures) if (c.sees(p.projectRef) && allows(c.caller, "read", p.projectRef.machineId)) c.send({ ...p.thumb, t: "screen_thumb" });
        } catch (e) {
          console.warn(`screens' pictures not shown: ${(e as Error).message}`);
        }
      }
    } catch (e) {
      console.warn(`screens' pictures not shown: ${(e as Error).message}`);
    }
  }
}

export const screens = perInstance((service) => new Screens(service));

/**
 * A node's `browser_rtc` (an answer, or a peer's end), on the instance holding its machine's link: to the instance its
 * peer's id names, which holds the app's socket. That instance is found by its own watches' rows, never by an address
 * the node gave.
 */
export async function rtcReport(service: Service, team: string, machine: string, r: BrowserRtcReport): Promise<void> {
  if (typeof r?.peer !== "string") return;
  const instance = r.peer.slice(0, r.peer.lastIndexOf("."));
  if (instance === service.instance.id) return screens(service).report(team, machine, r);
  const [row] = await service.db.one(team, (tx) => tx<{ address: string }[]>`select address from browser_watches where instance_id = ${instance} limit 1`);
  if (row) await service.peer(row.address, "/browser/rtc", { team, machine, report: r }).catch(() => undefined);
}


/**
 * A frame's picture, in base64, is at most this long: a screen's JPEG is far smaller. A machine is the team's own and
 * untrusted, so what it sends is weighed before anything decodes it.
 */
const FRAME_MAX_B64 = 4 << 20;
/** The most pixels a frame is decoded at: a 5K screen fits. One decode at this size takes about 64 MiB. */
export const FRAME_MAX_PIXELS = 16_000_000;

/** The pictures this instance makes, one at a time: each decode may take tens of MiB, and every team's rounds ask. */
export const shrinks = perInstance(() => new Turns(1));

/**
 * A frame made small: at most THUMB_SIDE a side, as a JPEG, one at a time on the instance. undefined for one that
 * doesn't decode, or that is too long or too large to: refused by its length and its header before it is decoded.
 */
export async function shrink(service: Service, frame: BrowserFrame): Promise<{ jpeg: Uint8Array; width: number; height: number } | undefined> {
  const b64 = frame.jpegB64;
  if (typeof b64 !== "string" || b64.length > FRAME_MAX_B64) return undefined;
  return await shrinks(service).run(async () => {
    try {
      const bytes = Buffer.from(b64, "base64");
      const meta = await new Bun.Image(bytes).metadata();
      if (meta.width * meta.height > FRAME_MAX_PIXELS) return undefined;
      const image = new Bun.Image(bytes, { maxPixels: FRAME_MAX_PIXELS });
      const jpeg = await image.resize(THUMB_SIDE, THUMB_SIDE, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: QUALITY }).bytes();
      return { jpeg, width: meta.width, height: meta.height };
    } catch {
      return undefined;
    }
  });
}

/** One round of a team's pictures: a short watch of each live screen its node can send, ended by its frame. */
export async function round(service: Service, team: string): Promise<number> {
  const s = screens(service);
  const found = await service.db.transaction(team, async (tx) => {
    const out: { projectRef: ProjectRef; sessionId: string; machine: string }[] = [];
    for (const session of await liveSessions(tx)) {
      const machine = await runsOn(tx, session);
      if (await can(service, tx, machine, CAP_BROWSER)) out.push({ projectRef: session.projectRef, sessionId: session.sessionId, machine });
    }
    return out;
  });
  const kept = s.pictures.get(team);
  if (kept) for (const id of kept.keys()) if (!found.some((f) => f.sessionId === id)) kept.delete(id);
  const made = await Promise.all(
    found.map(async (f) => {
      let got: (frame: BrowserFrame) => void = () => {};
      const frame = new Promise<BrowserFrame | undefined>((resolve) => {
        const timer = setTimeout(() => resolve(undefined), FRAME_WAIT);
        got = (frame) => {
          clearTimeout(timer);
          resolve(frame);
        };
      });
      // A JPEG only: the node sends one first, and H.264 only while every other watch decodes it.
      const watching = await live(service).watch(team, f.sessionId, f.machine, (frame) => frame.jpegB64 !== undefined && got(frame));
      const first = await frame;
      // The watch ends here, with its frame: the node stops sending.
      await watching.end();
      const small = first && (await shrink(service, first));
      if (!first || !small) return 0;
      s.keep(team, {
        projectRef: f.projectRef,
        thumb: { sessionId: first.sessionId, jpegB64: Buffer.from(small.jpeg).toString("base64"), width: small.width, height: small.height, at: isoMs(service.clock.now()) },
      });
      return 1;
    }),
  );
  return made.reduce((a: number, b: number) => a + b, 0);
}

const errorFrame = (e: ToolError) => ({ t: "error", ...e.toJSON() });

function refuse(c: Connection, e: unknown): void {
  if (!(e instanceof ToolError)) throw e;
  c.send(errorFrame(c.caller.kind === "human" ? e.forPerson() : e));
}

const browserWatch: AppHandler = async (from: From, msg, service) => {
  await listed(from);
  const c = screens(service).connection(from);
  const session = typeof msg.session === "string" ? msg.session : undefined;
  const fps = typeof msg.fps === "number" ? msg.fps : undefined;
  const asked = session === undefined ? undefined : { session, acks: msg.acks === true, fps, video: msg.video === true };
  // A peer of this connection's for this session, or none.
  const rtc = typeof msg.rtc === "string" && c.peers.get(msg.rtc)?.session === session ? msg.rtc : undefined;
  const a = c.asked;
  if (c.watch && a && asked && a.session === asked.session && a.acks === asked.acks && a.fps === asked.fps && a.video === asked.video) {
    if (rtc === c.rtc) return;
    if (rtc === undefined) return c.offPeer();
    c.rtc = rtc;
    return void (await c.watch.peer(true));
  }
  await c.stopWatch();
  if (session === undefined) return;
  const generation = c.generation;
  let bot: ProjectRef | undefined;
  const onFrame = (frame: BrowserFrame, skipped: number) => {
    if (c.generation !== generation || frame.sessionId !== session) return;
    if (!bot || !c.sees(bot)) return void c.stopWatch();
    c.lostBefore += skipped;
    // The node sends its newest frame again for each `on`: not again to a connection that has it.
    const link = (frame as LinkedFrame).link;
    if (c.last?.seq === frame.seq && c.last.link === link) return;
    c.last = { link, seq: frame.seq };
    // On the app's peer: it has this one already.
    if (c.rtc !== undefined) return;
    const h264 = frame.h264B64 !== undefined;
    const bytes = Math.floor((frame.jpegB64 ?? frame.h264B64 ?? "").length / 4) * 3;
    if (c.frames) {
      if (frame.perf !== undefined) c.perf = frame.perf;
      return c.frames.offer({ seq: frame.seq, bytes, h264, key: frame.key === true, data: { ...frame, t: "browser_frame" } });
    }
    // An app that doesn't ack: the newest frame each time. A stream that lost a frame starts again at a keyframe; a
    // JPEG is a whole picture whatever came before.
    if (h264 && !frame.key && c.needKey) return;
    if (c.slot?.h264) {
      c.needKey = true;
      void c.watch?.key().catch(() => {});
    }
    if (!h264 || frame.key) c.needKey = false;
    if (c.needKey) {
      c.slot = undefined;
      return;
    }
    c.slot = { frame: { ...frame, t: "browser_frame" }, seq: frame.seq, bytes, h264 };
    c.pump();
  };
  try {
    const at = await watchable(service, from.team, from.caller, session);
    if (!c.sees(at.bot)) throw noSession(session);
    bot = at.bot;
    // While its machine isn't linked, the app shows it waits for it, over the last picture, until the next frame.
    const waiting = (machine: string) => {
      if (c.generation === generation && c.sees(at.bot)) c.send({ t: "browser_waiting", sessionId: session, machineId: machine });
    };
    const watch = await live(service).watch(from.team, session, at.machine, onFrame, msg.video === true, waiting);
    // Replaced while it started: this one is no one's.
    if (c.generation !== generation) return void (await watch.end());
    c.watch = watch;
    c.bot = at.bot;
    c.asked = asked;
    if (msg.acks === true) {
      const frames: FrameSender<BrowserFrame & { t: "browser_frame" }> = new FrameSender<BrowserFrame & { t: "browser_frame" }>(
        {
          // The screen's newest measures go on the next frame that does, with this watch's link's (the hub's own
          // hub/browser/app.ts): a frame that came with older ones, or none, carries those.
          send: (f) => {
            // It may have waited here, for its turn or an ack, since before its person was taken off the bot.
            if (!c.sees(at.bot)) return void c.stopWatch();
            const perf = c.perf;
            if (perf === undefined) {
              const { perf: _older, ...plain } = f.data;
              return c.send(plain);
            }
            c.perf = undefined;
            // No link's measures before its first ack: the frames lost before it wait for the first read that has them.
            const link = frames.stats() as LinkPerf | undefined;
            if (link === undefined) return c.send({ ...f.data, perf });
            const skipped = link.skipped + c.lostBefore;
            c.lostBefore = 0;
            c.send({ ...f.data, perf: { ...perf, link: { ...link, skipped } } });
          },
          key: () => void watch.key().catch(() => {}),
          budget: (kbps) => void watch.budget(kbps).catch(() => {}),
        },
        fps,
      );
      c.frames = frames;
    }
    if (rtc !== undefined) {
      c.rtc = rtc;
      await watch.peer(true);
    }
  } catch (e) {
    refuse(c, e);
  }
};

const browserFrameAck: AppHandler = async (from, msg, service) => {
  const c = screens(service).connections.get(from.connection);
  // A frame may wait for this ack since before its person was taken off the bot.
  if (c?.bot && !c.sees(c.bot)) return void (await c.stopWatch());
  if (typeof msg.seq === "number") c?.frames?.ack(msg.seq);
};

/**
 * The app's `browser_rtc` (the hub's hub/browser/app.ts): an offer for a screen the key may watch goes on to its
 * machine, with whether input on the peer may drive it (a person's key with operate, as `browser_input` asks);
 * without one, the peer closes. Its node knows it by an id of this instance's (`<instance>.<n>`), so its answer finds
 * the way back here (`rtcReport`). Refused with a `browser_rtc` that says why, and the app stays on the socket.
 */
const browserRtc: AppHandler = async (from: From, msg, service) => {
  await listed(from);
  const c = screens(service).connection(from);
  const session = String(msg.session ?? "");
  const peer = String(msg.peer ?? "");
  const offer = typeof msg.offer === "string" ? msg.offer : undefined;
  const refuse = (error: string) => c.send({ t: "browser_rtc", session, peer, error });
  if (!peer) return;
  if (offer === undefined || c.peers.has(peer)) {
    await screens(service).closePeer(c, peer);
    if (offer === undefined) return;
  }
  if (c.peers.size >= MAX_APP_PEERS) return refuse(`This connection has ${MAX_APP_PEERS} screen peers open already.`);
  let held: Held;
  try {
    held = await service.db.transaction(from.team, async (tx) => {
      const s = await getOn(tx, session);
      const owner = s?.projectRef.machineId;
      if (!s || !owner || !allows(from.caller, "read", owner) || !(await sees(tx, s.projectRef))) throw new ToolError("not_found", `No screen ${session}.`);
      if (s.state !== "live") throw new ToolError("invalid", `Screen ${session} is ${s.state}.`);
      const machine = await runsOn(tx, s);
      if (!(await can(service, tx, machine, CAP_BROWSER_RTC))) throw new ToolError("invalid", `${machine}'s node isn't connected, or is too old for screens peer to peer.`);
      return { id: "", machine, session, bot: s.projectRef, input: isHuman(from.caller) && allows(from.caller, "operate", owner) };
    });
  } catch (e) {
    return refuse(e instanceof ToolError ? e.message : "The screen couldn't be read.");
  }
  if (!c.sees(held.bot)) return refuse(`No screen ${session}.`);
  held.id = screens(service).peerId(c, peer);
  c.peers.set(peer, held);
  const sent = await seams(service)
    .machines.send(from.team, held.machine, { t: "browser_rtc", sessionId: session, peer: held.id, offer, input: held.input } as never)
    .catch(() => false);
  if (!sent) {
    await screens(service).closePeer(c, peer);
    refuse(`${held.machine}'s node isn't connected.`);
  }
};

const browserInput: AppHandler = async (from: From, msg, service) => {
  const c = screens(service).connection(from);
  const session = String(msg.session);
  try {
    await input(service, from.team, from.caller, session, msg.input as BrowserInput);
    c.inputRefused = undefined;
  } catch (e) {
    if (e instanceof ToolError && c.inputRefused !== e.message) {
      // The reason only: never the input, which may be typed text.
      console.warn(`a person's browser input to ${session} refused: ${e.code}: ${e.message}`);
      c.inputRefused = e.message;
    }
    refuse(c, e);
  }
};

const screenThumbs: AppHandler = async (from: From, msg, service) => {
  await listed(from);
  const s = screens(service);
  const c = s.connection(from);
  // The page shows again (a reconnect, a second window) or no more.
  c.thumbs = msg.on === true;
  if (!c.thumbs) return;
  s.due(from.team);
  await s.show(from.team, [...(s.pictures.get(from.team)?.values() ?? [])], c);
};

export const APP: Readonly<Record<string, AppHandler>> = {
  browser_watch: browserWatch,
  browser_frame_ack: browserFrameAck,
  browser_input: browserInput,
  browser_rtc: browserRtc,
  screen_thumbs: screenThumbs,
};

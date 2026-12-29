// The links an instance holds, and a command for a machine wherever its link is.
//
// The hub has one process, so `commands.request(machine, frame)` finds the machine's socket in a map. Here the
// socket is on whichever instance took it, and that instance alone keeps it in memory (this file's map, gone with
// the instance); who holds a machine is a row (./rows.ts). A command for a machine held elsewhere goes to its
// holder over the peer server, and the node's reply comes back the same way:
//
//   asker  -- POST /link/request {id, team, machineId, frame, waitSec, from} -->  holder   (2 s to take it)
//   asker  <-- POST /link/reply   {id, frame} or {id, error}                  --  holder   (when the node answered)
//
// The request waits in memory on both sides, as it does in the hub's one process, and fails the same ways: the
// machine isn't linked (`offline`), its link dropped while the command ran (`lost`: also a holder that didn't take
// the request within 2 s, drained, or died, which the asker finds at its next beat), or no answer in time
// (`no_reply`). Nothing here is retried: whoever asked decides, as on the hub.
import { CLAUDE_PAGE_WAIT_SEC, NodeCommandError, type NodeCommandErrorReason, NodeCommands } from "fleetd/hub/link/commands";
import { step } from "fleetd/shared/timing";
import { CLOSE, type HubFrame, type NodeFrame, removedReason, REPLY_OF, type RequestTag } from "fleetd/shared/node_link";
import type { HubToNodeTag } from "fleetd/shared/wire_tags";
import { closeDelayMs, failure, perInstance, type Service, type Tx } from "../area.ts";
import { forgetRevoked, type Holder, holder } from "./rows.ts";
import { DEAD_SECONDS } from "../liveness.ts";

/** A link this instance holds: a welcomed socket. */
export type Live = {
  readonly team: string;
  readonly machineId: string;
  readonly linkId: number;
  write(frame: HubFrame): boolean;
  /** Sends what waits to go out, closes, and writes that the link ended. */
  close(code: number, reason: string): Promise<void>;
};

export type Reply<T extends RequestTag> = NodeFrame<(typeof REPLY_OF)[T]> & { id: string };
/** `refused`: the link refused the frame, so it never went out (a `lost` the hub's executor tells as not connected). */
type Failure = { reason: NodeCommandErrorReason; message: string; refused?: true };
/** An approval verified this particular socket: its frames go to that one only, on a peer path of their own, and not to
 * a replacement linked to the same holder. */
type Destination = { tx?: Tx; linkId?: number };
type Asked = { machineId: string; address: string; timer: Timer; resolve(frame: NodeFrame): void; reject(error: NodeCommandError): void };

const offline = (machineId: string): Failure => ({ reason: "offline", message: `${machineId}'s node is not linked to the workspace` });
const lost = (machineId: string): Failure => ({ reason: "lost", message: `the link to ${machineId}'s node dropped while the command ran` });
/** Whether a request failed because its link refused the frame (its socket closed before it went out), not dropped after. */
export const refusedFrame = (error: unknown): boolean => error instanceof NodeCommandError && (error as { refused?: unknown }).refused === true;
const marked = (error: NodeCommandError, failure: { refused?: true }) => (failure.refused ? Object.assign(error, { refused: true }) : error);
const REPLACED = "a newer link for this machine took over";
/** How long past a request's own wait the asker gives the holder's answer to cross back. */
const RELAY_GRACE_SEC = 5;

/** A request's name as a timed call's step: `session_call worktrees`, `node_action claude`; names only, never values. */
function asked(frame: HubFrame): string {
  const f = frame as { t: string; call?: { op?: unknown }; action?: unknown };
  const op = f.t === "session_call" ? f.call?.op : f.t === "node_action" ? f.action : undefined;
  return typeof op === "string" && /^[a-z][a-z0-9_]{0,40}$/.test(op) ? `${f.t} ${op}` : f.t;
}

/** The hub's wait for a request of this kind, in seconds (its hub/link/commands.ts, where it is private). */
function defaultWait(frame: HubFrame): number {
  const t = frame.t as HubToNodeTag;
  switch (t) {
    case "cmd_check":
    case "gated_run":
    case "gated_resume": {
      const timeout = Number(frame.timeoutSec ?? (t === "cmd_check" ? 120 : 0));
      return (Number.isFinite(timeout) ? timeout : 0) + 30;
    }
    case "node_action":
      switch (frame.action) {
        case "claude":
          return 45 * 60 + 60;
        // Its node may install Claude Code before the page.
        case "claude_login":
          return CLAUDE_PAGE_WAIT_SEC;
        case "claude_login_code":
          return 90;
        case "update":
          return 600;
        default:
          return 30;
      }
    default:
      return 30;
  }
}

export class Links {
  /** How long each wait of the link is; a test shortens them. */
  readonly timings = { heartbeatMs: 15_000, silenceMs: 45_000, helloMs: 10_000, runnerMs: 15_000 };
  /** Set by the drain: a call a machine makes from then on is told to try again. */
  stopping = false;
  private readonly live = new Map<string, Live>();
  /** The hub's request/reply over a link, one per team with a link here: machine ids are a team's own. */
  private readonly commands = new Map<string, NodeCommands>();
  /** Requests this instance sent to another one's link, until their answer comes back. */
  private readonly asked = new Map<string, Asked>();
  /** Reads of who holds a machine asked for in this turn of the event loop (`holderOf`). */
  private readonly looking = new Map<string, Promise<Holder | undefined>>();
  /** Links whose end is being written: the drain waits for them, so the database isn't closed under one. */
  private readonly ends = new Set<Promise<void>>();
  /** Frames a link held here refused, counted: a request's own write is the one made while it is sent. */
  private refusals = 0;

  constructor(private readonly service: Service) {}

  /** The link this instance holds for the machine. */
  local(team: string, machineId: string): Live | undefined {
    return this.live.get(`${team}/${machineId}`);
  }

  commandsOf(team: string): NodeCommands {
    let commands = this.commands.get(team);
    if (!commands) this.commands.set(team, (commands = new NodeCommands()));
    return commands;
  }

  /** A welcomed link: the machine's from here on, in place of an older one held here. Returns the detach. */
  attach(link: Live): () => void {
    const key = `${link.team}/${link.machineId}`;
    const previous = this.live.get(key);
    this.live.set(key, link);
    if (previous) void previous.close(CLOSE.REPLACED, REPLACED);
    const detach = this.commandsOf(link.team).attach(link.machineId, link.linkId, (frame) => {
      const written = link.write(frame);
      if (!written) this.refusals += 1;
      return written;
    });
    return () => {
      detach();
      if (this.live.get(key) === link) this.live.delete(key);
      if (![...this.live.values()].some((other) => other.team === link.team)) this.commands.delete(link.team);
    };
  }

  /** A link's end, while it is written. */
  ending(end: Promise<void>): void {
    this.ends.add(end);
    void end.finally(() => this.ends.delete(end));
  }

  /**
   * Sends `frame` to the machine's node and resolves with its reply, at most `waitSec` (by default the hub's wait
   * for its kind), whichever instance holds the link. Rejects with the hub's NodeCommandError.
   *
   * A caller inside a transaction hands it over as `tx`, here and to `send`: who holds the link is then read in it.
   * Without it the read takes a connection of its own, so a caller that already holds one passes it on.
   */
  request<T extends RequestTag>(team: string, machineId: string, frame: HubFrame<T>, options: Destination & { waitSec?: number } = {}): Promise<Reply<T>> {
    // A timed call's round trip to the node, by the frame's kind and a session call's operation.
    return step("node", asked(frame), () => this.requested(team, machineId, frame, options));
  }

  private requested<T extends RequestTag>(team: string, machineId: string, frame: HubFrame<T>, options: Destination & { waitSec?: number }): Promise<Reply<T>> {
    const local = this.local(team, machineId);
    if (local) {
      if (options.linkId !== undefined && options.linkId !== local.linkId) return Promise.reject(new NodeCommandError(machineId, "offline", REPLACED));
      return this.requestHere(team, machineId, frame, options.waitSec);
    }
    if (!REPLY_OF[frame.t as T]) return Promise.reject(new NodeCommandError(machineId, "invalid", `${frame.t} is not a request with a reply`));
    const waitSec = options.waitSec ?? defaultWait(frame);
    const id = crypto.randomUUID();
    return new Promise<Reply<T>>((resolve, reject) => {
      const fail = (failure: Failure) => this.failed(id, failure);
      const timer = setTimeout(() => fail({ reason: "no_reply", message: `${machineId}'s node did not answer within ${waitSec} s` }), (waitSec + RELAY_GRACE_SEC) * 1000);
      this.asked.set(id, { machineId, address: "", timer, resolve: resolve as (frame: NodeFrame) => void, reject });
      void this.relay(team, machineId, options.linkId === undefined ? "/link/request" : "/link/bound-request", { id, frame, linkId: options.linkId, waitSec, from: this.service.instance.peerAddress }, options.tx, id).then(
        (failure) => failure && fail(failure),
        (error) => {
          this.failed(id, offline(machineId));
          console.error(`node link: reading a machine's holder failed: ${failure(error)}`);
        },
      );
    });
  }

  /** Sends one frame that wants no reply to the machine's node, whichever instance holds the link. */
  async send(team: string, machineId: string, frame: HubFrame, options: Destination = {}): Promise<void> {
    const local = this.local(team, machineId);
    if (local) {
      if (options.linkId !== undefined && options.linkId !== local.linkId) throw new NodeCommandError(machineId, "offline", REPLACED);
      return this.commandsOf(team).send(machineId, frame);
    }
    const failure = await this.relay(team, machineId, options.linkId === undefined ? "/link/send" : "/link/bound-send", { frame, linkId: options.linkId }, options.tx);
    if (failure) throw new NodeCommandError(machineId, failure.reason, failure.message);
  }

  /** Hands `body` to the instance holding the machine's link; why it couldn't, or undefined when that one took it. */
  private async relay(team: string, machineId: string, path: string, body: Record<string, unknown>, tx?: Tx, id?: string): Promise<Failure | undefined> {
    const { instance, peer } = this.service;
    let at: Awaited<ReturnType<typeof holder>>;
    // A read that fails in the caller's transaction is the caller's to hear of: its transaction is over.
    if (tx) at = await holder(tx, machineId);
    else {
      try {
        at = await this.holderOf(team, machineId);
      } catch (error) {
        console.error(`node link: reading a machine's holder failed: ${failure(error)}`);
        return offline(machineId);
      }
    }
    if (!at || at.instanceId === instance.id) return offline(machineId);
    const waiting = id === undefined ? undefined : this.asked.get(id);
    if (waiting) waiting.address = at.address;
    const answer = await peer(at.address, path, { ...body, team, machineId });
    // A holder that doesn't answer in 2 s has died or is cut off: the command didn't run, as far as anyone can tell.
    if (!answer?.ok) return lost(machineId);
    return ((await answer.json()) as { error?: Failure }).error;
  }

  /**
   * Who holds the machine's link, read once for every request made in one turn of the event loop: a call that asks a
   * machine about each of its agents at once takes one connection for them all. None of them is told anything older
   * than its own read would say, as the read hasn't begun yet.
   */
  private holderOf(team: string, machineId: string): Promise<Holder | undefined> {
    const key = `${team}/${machineId}`;
    let read = this.looking.get(key);
    if (!read) {
      read = this.service.db.transaction(team, (tx) => holder(tx, machineId));
      this.looking.set(key, read);
      setImmediate(() => this.looking.delete(key));
    }
    return read;
  }

  /** A request over the link held here; one whose frame the link refused fails marked so (`refusedFrame`). */
  private requestHere<T extends RequestTag>(team: string, machineId: string, frame: HubFrame<T>, waitSec: number | undefined): Promise<Reply<T>> {
    const before = this.refusals;
    // The hub's request writes the frame before it returns: a refusal counted meanwhile is this frame's.
    const reply = this.commandsOf(team).request(machineId, frame, waitSec === undefined ? {} : { waitSec });
    if (this.refusals === before) return reply;
    return reply.catch((error: unknown) => {
      throw error instanceof NodeCommandError ? marked(error, { refused: true }) : error;
    });
  }

  private failed(id: string, failure: Failure): void {
    const waiting = this.asked.get(id);
    if (!waiting) return;
    this.asked.delete(id);
    clearTimeout(waiting.timer);
    waiting.reject(marked(new NodeCommandError(waiting.machineId, failure.reason, failure.message), failure));
  }

  /** POST /link/request, on the holder: the node's reply, or why none came, goes back to `from`. */
  async onRequest(request: Request): Promise<Response> {
    const { id, team, machineId, frame, waitSec, from, linkId } = (await request.json()) as { linkId?: number; id: string; team: string; machineId: string; frame: HubFrame<RequestTag>; waitSec: number; from: string };
    const link = this.local(team, machineId);
    if (!link || (linkId !== undefined && link.linkId !== linkId)) return Response.json({ error: offline(machineId) });
    const answer = async (body: Record<string, unknown>) => {
      // Once more when the asker didn't take it; an asker that died waits for nothing.
      if (!(await this.service.peer(from, "/link/reply", { id, ...body }))?.ok) await this.service.peer(from, "/link/reply", { id, ...body });
    };
    void this.requestHere(team, machineId, frame, waitSec).then(
      (reply) => answer({ frame: reply }),
      (error) => answer({ error: error instanceof NodeCommandError ? { reason: error.reason, message: error.message, ...(refusedFrame(error) ? { refused: true } : {}) } : lost(machineId) }),
    );
    return Response.json({});
  }

  /** POST /link/reply, on the asker. */
  async onReply(request: Request): Promise<Response> {
    const { id, frame, error } = (await request.json()) as { id: string; frame?: NodeFrame; error?: Failure };
    const waiting = this.asked.get(id);
    if (waiting && frame) {
      this.asked.delete(id);
      clearTimeout(waiting.timer);
      waiting.resolve(frame);
    } else if (error) this.failed(id, error);
    return Response.json({});
  }

  /** POST /link/send, on the holder. */
  async onSend(request: Request): Promise<Response> {
    const { team, machineId, frame, linkId } = (await request.json()) as { team: string; machineId: string; frame: HubFrame; linkId?: number };
    const link = this.local(team, machineId);
    if (!link || (linkId !== undefined && link.linkId !== linkId)) return Response.json({ error: offline(machineId) });
    return Response.json(link.write(frame) ? {} : { error: lost(machineId) });
  }

  /** POST /link/replaced, on an instance that held the machine's link when another welcomed a newer one. */
  async onReplaced(request: Request): Promise<Response> {
    const { team, machineId, linkId } = (await request.json()) as { team: string; machineId: string; linkId: number };
    const link = this.local(team, machineId);
    if (link && link.linkId < linkId) void link.close(CLOSE.REPLACED, REPLACED);
    return Response.json({});
  }

  /**
   * machine_remove committed: the machine's link, wherever it is, ends now rather than at its next heartbeat. Run
   * after the removal's transaction, never inside one; it never throws, since a holder that doesn't hear ends the
   * link at that heartbeat anyway.
   */
  async removed(team: string, machineId: string): Promise<void> {
    try {
      const at = await this.service.db.transaction(team, (tx) => holder(tx, machineId));
      if (!at) return;
      if (at.instanceId === this.service.instance.id) await this.revoke(team, machineId);
      else await this.service.peer(at.address, "/link/removed", { team, machineId });
    } catch (error) {
      console.error(`node link: a removed machine's link wasn't told: ${failure(error)}`);
    }
  }

  /** POST /link/removed, on the instance holding the link of a machine just removed. */
  async onRemoved(request: Request): Promise<Response> {
    const { team, machineId } = (await request.json()) as { team: string; machineId: string };
    try {
      await this.revoke(team, machineId);
    } catch (error) {
      console.error(`node link: a removed machine's link wasn't ended: ${failure(error)}`);
    }
    return Response.json({});
  }

  /** Ends the link held here when its key is gone (rows.ts `forgetRevoked`), as its next heartbeat would. */
  private async revoke(team: string, machineId: string): Promise<void> {
    const link = this.local(team, machineId);
    if (!link) return;
    const { db, clock } = this.service;
    if (await db.transaction(team, (tx) => forgetRevoked(tx, clock, machineId, link.linkId))) await link.close(CLOSE.UNAUTHORIZED, removedReason(machineId));
  }

  /** With the instance's beat: a request whose holder died since it took it will never be answered. */
  async beat(): Promise<void> {
    if (this.asked.size === 0) return;
    const rows = await this.service.db.sql<{ address: string }[]>`select address from instances where seen_at > now() - make_interval(secs => ${DEAD_SECONDS})`;
    const alive = new Set(rows.map((row) => row.address));
    for (const [id, waiting] of this.asked) {
      if (waiting.address !== "" && !alive.has(waiting.address)) this.failed(id, lost(waiting.machineId));
    }
  }

  /**
   * The instance stops: every link closes with 1012, a few at a time, and its node dials again at once, to
   * whichever instance takes it. Commands in flight on them fail as lost, as on a hub that restarts.
   */
  async drain(): Promise<void> {
    this.stopping = true;
    const all = [...this.live.values()];
    await Promise.all(all.map((link, i) => Bun.sleep(closeDelayMs(i, all.length)).then(() => link.close(CLOSE.RESTART, "workspace restarting"))));
    await Promise.all(this.ends);
  }
}

export const links = perInstance((service) => new Links(service));

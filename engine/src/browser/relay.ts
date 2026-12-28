// The relay for sessions hosted on another machine than their agent's (the hub's hub/machine_roles/relay.ts): what a
// session streams (a browser's CDP) between the agent's node and the runner's, through the service, one websocket
// channel per connection the agent's driver makes.
//
// Each hosted session has one token for its agent's side, minted at its start and given only to the agent's node (the
// service keeps its SHA-256 in the session's place). A connection on `/relay/<token>` names the session; the service
// then mints a one-time channel token, asks the runner's node to connect it (`relay_dial`), and pipes the two sockets
// message for message until either ends. Nothing here logs a message, a payload or a token.
//
// The hub joins the two sockets in its one process. Here the runner's side may reach another instance than the
// agent's: the channel is a row of `browser_relays` (where the agent's side is), the runner's instance claims it and
// says so to the agent's, and from then each instance posts what its socket sends to the other's over the peer path
// `/browser/relay`, in pieces of at most PIECE bytes, one after another and in order. A side that closes closes the
// other. The sockets and what waits to be sent stay with the instance holding them.
import { newRelayToken } from "fleetd/hub/machine_roles/placement";
import { DIAL_WAIT, GONE_HEADER, goneProof, hashToken, isToken } from "fleetd/hub/machine_roles/relay_rules";
import type { Place } from "fleetd/hub/machine_roles/placement";
import { type AreaSocket, type Channel, perInstance, type Service } from "../area.ts";
import { placeByRelay } from "./places.ts";
import { seams } from "./seams.ts";

/** The most of a message one post carries: a 128 MB screenshot goes in many. */
const PIECE = 1 << 20;

type Message = string | Buffer;
type Side = "agent" | "runner";

/** One channel's side on this instance: its socket, and how what it sends reaches the other side. */
type Held = {
  team: string;
  channel: string;
  side: Side;
  ws: AreaSocket;
  /** The other side's socket when it is on this instance too. */
  peer: AreaSocket | undefined;
  /** The other side's instance when it is elsewhere. */
  address: string | undefined;
  /** What the socket sent before the other side was there. */
  early: Message[];
  /** Posts to the other instance, one after another. */
  chain: Promise<void>;
  /** A message arriving from the other instance in pieces. */
  parts: { text: boolean; pieces: Buffer[] } | undefined;
  closed: boolean;
  timer: Timer | undefined;
};

/** What one instance posts to another for a side it holds: the other side joined, a piece of a message, or the end. */
export type Posted = { team: string; channel: string; to: Side; joined?: string; closed?: boolean; text?: boolean; last?: boolean; data?: string };

type State = { kind: "agent"; place: Place } | { kind: "runner"; channel: string; agent: { instance: string; address: string } };

export class Relays {
  /** This instance's sides, by `<team>/<channel hash>/<side>`. */
  readonly held = new Map<string, Held>();
  /** Every message piped, for tests that the service carried only what the nodes sent. */
  tap: ((payload: Message) => void) | undefined;
  constructor(private readonly service: Service) {}

  private key = (team: string, channel: string, side: Side) => `${team}/${channel}/${side}`;

  /** The agent's side opened: a channel token for the runner's node, and its dial. */
  async agentOpened(ws: AreaSocket, place: Place): Promise<void> {
    const team = ws.data.team;
    const token = newRelayToken();
    const channel = hashToken(token);
    const held = this.hold(team, channel, "agent", ws);
    await this.service.db.transaction(team, (tx) => tx`
      insert into browser_relays (token_hash, place_id, agent_instance, agent_address)
      values (${channel}, ${place.key}, ${this.service.instance.id}, ${this.service.instance.peerAddress})`);
    held.timer = setTimeout(() => {
      if (held.peer === undefined && held.address === undefined) this.close(held);
    }, DIAL_WAIT);
    const dialed = await seams(this.service).machines.send(team, place.runner, { t: "relay_dial", hostKey: place.key, token, stream: "cdp" });
    if (!dialed) this.close(held);
  }

  /** The runner's side opened on this instance: joined to the agent's, here or on its own instance. */
  async runnerOpened(ws: AreaSocket, channel: string, agent: { instance: string; address: string }): Promise<void> {
    const team = ws.data.team;
    const held = this.hold(team, channel, "runner", ws);
    if (agent.instance === this.service.instance.id) {
      const other = this.held.get(this.key(team, channel, "agent"));
      if (!other || other.closed) return this.close(held);
      clearTimeout(other.timer);
      other.peer = ws;
      held.peer = other.ws;
      for (const m of other.early.splice(0)) this.pipe(other, m);
      return;
    }
    held.address = agent.address;
    const answer = await this.service.peer(agent.address, "/browser/relay", { team, channel, to: "agent", joined: this.service.instance.peerAddress });
    if (!answer?.ok || !((await answer.json()) as { ok?: boolean }).ok) this.close(held);
  }

  private hold(team: string, channel: string, side: Side, ws: AreaSocket): Held {
    const held: Held = { team, channel, side, ws, peer: undefined, address: undefined, early: [], chain: Promise.resolve(), parts: undefined, closed: false, timer: undefined };
    this.held.set(this.key(team, channel, side), held);
    (ws.data as { held?: Held }).held = held;
    return held;
  }

  /** What a side's socket sent: to the other side, wherever it is; held back until there is one. */
  pipe(from: Held, message: Message): void {
    if (from.closed) return;
    this.tap?.(message);
    if (from.peer) {
      from.peer.send(message);
      return;
    }
    if (from.address === undefined) {
      from.early.push(message);
      return;
    }
    const address = from.address;
    const to: Side = from.side === "agent" ? "runner" : "agent";
    const text = typeof message === "string";
    const bytes = text ? Buffer.from(message) : message;
    from.chain = from.chain.then(async () => {
      for (let at = 0; at < Math.max(bytes.length, 1) && !from.closed; at += PIECE) {
        const piece = bytes.subarray(at, at + PIECE);
        const last = at + PIECE >= bytes.length;
        const answer = await this.service.peer(address, "/browser/relay", { team: from.team, channel: from.channel, to, text, last, data: piece.toString("base64") });
        if (!answer?.ok || !((await answer.json()) as { ok?: boolean }).ok) return this.close(from);
      }
    });
  }

  /** A post from the other side's instance, for a side held here. */
  async posted(body: Posted): Promise<boolean> {
    const held = this.held.get(this.key(body.team, body.channel, body.to));
    if (!held || held.closed) return false;
    if (body.closed) {
      this.close(held, false);
      return true;
    }
    if (body.joined !== undefined) {
      // The runner's side is on another instance now: what the agent's side held back goes there.
      clearTimeout(held.timer);
      held.address = body.joined;
      for (const m of held.early.splice(0)) this.pipe(held, m);
      return true;
    }
    const piece = Buffer.from(body.data ?? "", "base64");
    const parts = (held.parts ??= { text: body.text === true, pieces: [] });
    parts.pieces.push(piece);
    if (body.last) {
      held.parts = undefined;
      const whole = Buffer.concat(parts.pieces);
      held.ws.send(parts.text ? whole.toString() : whole);
    }
    return true;
  }

  /** A side ends: its socket, the other side (here or by a post), and the channel's row. */
  close(held: Held, tell = true): void {
    if (held.closed) return;
    held.closed = true;
    clearTimeout(held.timer);
    this.held.delete(this.key(held.team, held.channel, held.side));
    try {
      held.ws.close();
    } catch {}
    if (held.peer) {
      const other = this.held.get(this.key(held.team, held.channel, held.side === "agent" ? "runner" : "agent"));
      if (other) this.close(other, false);
      else held.peer.close();
    } else if (held.address !== undefined && tell) {
      const to: Side = held.side === "agent" ? "runner" : "agent";
      const address = held.address;
      void held.chain.then(() => this.service.peer(address, "/browser/relay", { team: held.team, channel: held.channel, to, closed: true }));
    }
    if (held.side === "agent") void this.service.db.transaction(held.team, (tx) => tx`delete from browser_relays where token_hash = ${held.channel}`).catch(() => {});
  }
}

export const relays = perInstance((service) => new Relays(service));

const heldOf = (ws: AreaSocket) => (ws.data as { held?: Held }).held;

/** `/relay/<token>`: the runner's side of a channel the service asked it for, or an agent's node opening one. */
export const relaySocket: Channel = {
  async upgrade(asked, service) {
    const token = asked.params.token ?? "";
    if (!isToken(token)) return new Response("not a fleetd session relay", { status: 403 });
    const hashed = hashToken(token);
    try {
      return await service.db.transaction(asked.team, async (tx) => {
        // A channel the agent's side opened within DIAL_WAIT, claimed once: the runner's side.
        const [claimed] = await tx<{ agent_instance: string; agent_address: string }[]>`
          update browser_relays set runner_instance = ${service.instance.id}, runner_address = ${service.instance.peerAddress}
          where token_hash = ${hashed} and runner_instance is null and created_at > now() - make_interval(secs => ${DIAL_WAIT / 1000})
          returning agent_instance, agent_address`;
        if (claimed) return { kind: "runner", channel: hashed, agent: { instance: claimed.agent_instance, address: claimed.agent_address } } satisfies State;
        const place = await placeByRelay(tx, hashed);
        if (place) return { kind: "agent", place } satisfies State;
        return new Response("no session open at this relay", { status: 410, headers: { [GONE_HEADER]: goneProof(hashed) } });
      });
    } catch (e) {
      console.warn(`session relay: lookup failed: ${(e as Error).message}`);
      return new Response("fleetd failed", { status: 500 });
    }
  },
  async open(ws, service) {
    const state = ws.data.state as State;
    if (state.kind === "agent") await relays(service).agentOpened(ws, state.place);
    else await relays(service).runnerOpened(ws, state.channel, state.agent);
  },
  message(ws, raw, service) {
    const held = heldOf(ws);
    if (held) relays(service).pipe(held, raw);
  },
  close(ws, _code, _reason, service) {
    const held = heldOf(ws);
    if (held) relays(service).close(held);
  },
};

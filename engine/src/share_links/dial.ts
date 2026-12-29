// A byte stream to a shared port: what the proxy (fleetd's hub/share_links/proxy) speaks HTTP and WebSockets over.
//
// - A machine of the workspace's own: the instance asks its node to dial back (`preview_dial`, with a one-time token,
//   as a session relay's runner dials), and the node connects `/preview/<token>` on the workspace's address to
//   127.0.0.1:<port>, its bytes as binary messages. The dial may land on another instance than the one that asked
//   (share_link_dials says which asked): that one hands its bytes over the peer path `/share_links/join`, both ways
//   in one request's and its answer's bodies.
// - fleetd's computers: the session's own computer, on the instance that holds the team's
//   (src/plugs.ts `computerHere`); from another one over `/share_links/box`.
//
// Nothing here logs a byte, a token or a path.
import { createHash } from "node:crypto";
import { Duplex } from "node:stream";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { HubFrame } from "fleetd/shared/node_link";
import { DIAL_WAIT, isToken, newToken } from "fleetd/hub/share_links/rules";
import { type AreaSocket, type Channel, failure, perInstance, type PeerHandler, type Service } from "../area.ts";
import { links } from "../link/area.ts";
import { computerHere, computersAt } from "../plugs.ts";
import type { LinkRow } from "./rows.ts";

/** How long a machine has to dial back, as a relay's runner has. */
export const DIAL_MS = DIAL_WAIT;
/** What a machine's socket may hold unsent before a write waits: a slow phone never holds a page's worth in memory. */
const SOCKET_BACKLOG = 4 << 20;
const TEAM_HEADER = "x-fleetd-team";
const DIAL_HEADER = "x-fleetd-dial";
const THREAD_HEADER = "x-fleetd-thread";
const PORT_HEADER = "x-fleetd-port";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** No way to the port now: what the visitor reads, in one line. */
export class Unreachable extends Error {}

/**
 * The first byte of a peer answer's body, which the asker drops: Bun sends a streamed answer's head only with its
 * first byte, and the asker's side speaks first (an HTTP request), so without it each would wait on the other.
 */
export const OPENED = 1;

/**
 * A Duplex over a body going out (`outgoing`, what is written) and one coming in, attached once there is one
 * (`attach`): one end of a peer request, either side. An answer's body (`answering`) opens with OPENED, and an answer
 * attached (`answered`) has it dropped.
 */
export function bodies(answering = false): { duplex: Duplex; outgoing: ReadableStream<Uint8Array>; attach(incoming: ReadableStream<Uint8Array>, answered?: boolean): void } {
  const queue: Uint8Array[] = answering ? [new Uint8Array([OPENED])] : [];
  let first = false;
  let ended = false;
  let wake: (() => void) | undefined;
  const finish = () => {
    ended = true;
    wake?.();
  };
  const outgoing = new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        while (!queue.length && !ended) await new Promise<void>((r) => (wake = r));
        const b = queue.shift();
        if (!b) return c.close();
        c.enqueue(b);
      },
      cancel: () => finish(),
    },
    { highWaterMark: 0 },
  );
  let reader: { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } | undefined;
  let waiting: (() => void) | undefined;
  const duplex = new Duplex({
    write(chunk: Buffer, _encoding, done) {
      queue.push(new Uint8Array(chunk));
      wake?.();
      done();
    },
    final(done) {
      finish();
      done();
    },
    read() {
      const pump = (): void => {
        if (!reader) return void (waiting = pump);
        reader.read().then(
          ({ done, value }) => {
            if (done || !value) return void this.push(null);
            const bytes = first && value[0] === OPENED ? value.subarray(1) : value;
            first = false;
            if (bytes.length === 0) return pump();
            this.push(Buffer.from(bytes));
          },
          (error: unknown) => this.destroy(error as Error),
        );
      };
      pump();
    },
    destroy(error, done) {
      finish();
      reader?.cancel().catch(() => {});
      done(error);
    },
  });
  return {
    duplex,
    outgoing,
    attach(incoming, answered = false) {
      first = answered;
      reader = incoming.getReader();
      const go = waiting;
      waiting = undefined;
      go?.();
    },
  };
}

/** A Duplex over a machine's socket: its binary messages in, what is written out as binary messages. */
function socketDuplex(ws: AreaSocket): Duplex {
  return new Duplex({
    async write(chunk: Buffer, _encoding, done) {
      while (ws.readyState === 1 && ws.getBufferedAmount() > SOCKET_BACKLOG) await Bun.sleep(5);
      if (ws.readyState !== 1) return done(new Error("the machine's connection closed"));
      ws.sendBinary(chunk);
      done();
    },
    final(done) {
      ws.close(1000);
      done();
    },
    read() {},
    destroy(error, done) {
      try {
        ws.close(1000);
      } catch {}
      done(error);
    },
  });
}

type Waiter = { resolve(d: Duplex): void; reject(e: Error): void; timer: Timer };
type DialState = { hash: string; at: { instance: string; address: string } };
type Held = { duplex?: Duplex; handed?: ReturnType<typeof bodies> };

class Dials {
  /** The dials this instance asked for and waits on, by the token's hash. */
  readonly waiting = new Map<string, Waiter>();
  constructor(private readonly service: Service) {}

  /**
   * A connection to `port` on the machine, which it dials back; inside the session `thread`'s own computer there when
   * the node runs that session in one (the agent's port, never the host's of the same number).
   */
  async machine(team: string, machineId: string, port: number, thread?: string): Promise<Duplex> {
    const token = newToken();
    const hash = sha256(token);
    const { db, instance, clock } = this.service;
    await db.transaction(team, (tx) => tx`
      insert into share_link_dials (token_hash, instance_id, address, created_ms) values (${hash}, ${instance.id}, ${instance.peerAddress}, ${clock.now()})`);
    const dialed = new Promise<Duplex>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(hash);
        reject(new Unreachable("The machine running this preview didn't answer in time: it may be offline."));
      }, DIAL_MS);
      this.waiting.set(hash, { resolve, reject, timer });
    });
    try {
      await links(this.service).send(team, machineId, { t: "preview_dial", token, port, ...(thread === undefined ? {} : { thread }) } as HubFrame);
    } catch {
      this.settle(hash)?.reject(new Unreachable("The machine running this preview is offline, so the preview can't open."));
    }
    return await dialed.finally(() => void db.transaction(team, (tx) => tx`delete from share_link_dials where token_hash = ${hash}`).catch(() => {}));
  }

  settle(hash: string): Waiter | undefined {
    const w = this.waiting.get(hash);
    if (!w) return undefined;
    this.waiting.delete(hash);
    clearTimeout(w.timer);
    return w;
  }
}

export const dials = perInstance((service) => new Dials(service));

/** `/preview/<token>`, on the workspace's address: a machine dialling back a connection its instance asked for. */
export const dialSocket: Channel = {
  async upgrade(asked, service) {
    const token = asked.params.token ?? "";
    if (!isToken(token)) return new Response("not a fleetd preview dial", { status: 403 });
    const hash = sha256(token);
    try {
      const [row] = await service.db.transaction(asked.team, (tx) => tx<{ instance_id: string; address: string }[]>`
        delete from share_link_dials where token_hash = ${hash} and created_ms > ${service.clock.now() - DIAL_MS} returning instance_id, address`);
      if (!row) return new Response("no preview waits on this dial", { status: 410 });
      // The node's port took no connection: a plain GET says so, and the visitor hears at once, not at DIAL_MS.
      if (asked.url.searchParams.get("refused") === "1") {
        if (row.instance_id === service.instance.id) refused(service, hash);
        else await service.peer(row.address, "/share_links/refused", { hash });
        return new Response(null, { status: 204 });
      }
      return { hash, at: { instance: row.instance_id, address: row.address } } satisfies DialState;
    } catch (e) {
      console.warn(`share links: a dial's lookup failed: ${failure(e)}`);
      return new Response("fleetd failed", { status: 500 });
    }
  },
  async open(ws, service) {
    const state = ws.data.state as DialState;
    const held = ws.data.state as DialState & Held;
    if (state.at.instance === service.instance.id) {
      const w = dials(service).settle(state.hash);
      if (!w) return ws.close(1000);
      held.duplex = socketDuplex(ws);
      w.resolve(held.duplex);
      return;
    }
    // The instance that asked is another: the socket's bytes go there in a peer request's body, and its answer's
    // come back.
    const handed = bodies();
    held.handed = handed;
    try {
      const res = await service.peerStream(state.at.address, "/share_links/join", { [TEAM_HEADER]: ws.data.team, [DIAL_HEADER]: state.hash }, handed.outgoing);
      if (!res.ok || !res.body) throw new Error(`the instance that asked answered ${res.status}`);
      handed.attach(res.body, true);
    } catch {
      handed.duplex.destroy();
      return ws.close(1011);
    }
    handed.duplex.on("data", (chunk: Buffer) => ws.readyState === 1 && ws.sendBinary(chunk));
    handed.duplex.on("end", () => ws.close(1000));
    handed.duplex.on("error", () => ws.close(1011));
  },
  message(ws, raw) {
    const held = ws.data.state as Held;
    const bytes = typeof raw === "string" ? Buffer.from(raw) : raw;
    if (held.duplex) held.duplex.push(bytes);
    else held.handed?.duplex.write(bytes);
  },
  close(ws) {
    const held = ws.data.state as Held | undefined;
    held?.duplex?.push(null);
    held?.duplex?.destroy();
    held?.handed?.duplex.end();
  },
};

/** The dial `hash` waits on here ends: its port took no connection. */
function refused(service: Service, hash: string): void {
  dials(service).settle(hash)?.reject(new Unreachable("Nothing is running at the shared address any more: start the dev server again, then reload."));
}

/** `/share_links/refused`: a machine's port refused a dial this instance asked for, as another instance heard. */
export const refusedPeer: PeerHandler = async (request, service) => {
  const { hash } = (await request.json().catch(() => ({}))) as { hash?: unknown };
  if (typeof hash === "string") refused(service, hash);
  return Response.json({ ok: true });
};

/** `/share_links/join`: a machine's dial-back reached another instance, which hands its bytes here. */
export const joinPeer: PeerHandler = async (request, service, forever) => {
  const hash = request.headers.get(DIAL_HEADER) ?? "";
  const w = dials(service).settle(hash);
  if (!w || !request.body) return Response.json({ error: "no preview waits on this dial here" }, { status: 410 });
  forever();
  const handed = bodies(true);
  handed.attach(request.body);
  w.resolve(handed.duplex);
  return new Response(handed.outgoing);
};

// ── fleetd's computers ───────────────────────────────────────────────────────────────────────────────────────────

/** The session's computer's `port`, on this instance when it holds the team's computers. */
async function boxHere(service: Service, team: string, thread: string, port: number): Promise<Duplex | "elsewhere"> {
  const computer = await computerHere(service, team, thread);
  if (computer === "elsewhere") return computer;
  if (!computer) throw new Unreachable("The agent's computer isn't running now, so its preview can't open.");
  // 127.0.0.1, then ::1: a dev server bound to `localhost` may take only one, and in a computer's image Vite takes ::1
  // alone (as fleetd's node does for a machine of the team's own).
  for (const host of ["127.0.0.1", "::1"]) {
    try {
      return await computer.guest.dial(host, port);
    } catch {}
  }
  throw new Unreachable(`Nothing answers on port ${port} on the agent's computer.`);
}

/** A connection to `port` in the session's computer on fleetd's computers, from whichever instance holds it. */
async function box(service: Service, team: string, thread: string, port: number): Promise<Duplex> {
  const here = await boxHere(service, team, thread, port);
  if (here !== "elsewhere") return here;
  const address = await computersAt(service, team);
  if (address === undefined) throw new Unreachable("The agent's computer isn't running now, so its preview can't open.");
  const handed = bodies();
  let res: Response;
  try {
    res = await service.peerStream(address, "/share_links/box", { [TEAM_HEADER]: team, [THREAD_HEADER]: thread, [PORT_HEADER]: String(port) }, handed.outgoing);
  } catch {
    throw new Unreachable("The agent's computer didn't answer: try again in a moment.");
  }
  if (!res.ok || !res.body) {
    const why = ((await res.json().catch(() => ({}))) as { error?: string }).error;
    throw new Unreachable(why ?? "The agent's computer didn't answer: try again in a moment.");
  }
  handed.attach(res.body, true);
  return handed.duplex;
}

/** `/share_links/box`, on the holder: a connection into one of the team's computers for another instance. */
export const boxPeer: PeerHandler = async (request, service, forever) => {
  const team = request.headers.get(TEAM_HEADER) ?? "";
  const thread = request.headers.get(THREAD_HEADER) ?? "";
  const port = Number(request.headers.get(PORT_HEADER));
  if (!request.body || !Number.isInteger(port) || port < 1 || port > 65535) return Response.json({ error: "not a preview dial" }, { status: 400 });
  let dialed: Duplex | "elsewhere";
  try {
    dialed = await boxHere(service, team, thread, port);
  } catch (error) {
    return Response.json({ error: error instanceof Unreachable ? error.message : "The agent's computer didn't answer." }, { status: 502 });
  }
  if (dialed === "elsewhere") return Response.json({ error: "The agent's computer is moving: try again in a moment." }, { status: 421 });
  forever();
  const handed = bodies(true);
  handed.attach(request.body);
  joined(handed.duplex, dialed);
  return new Response(handed.outgoing);
};

/** Two streams piped both ways until either ends or fails, which ends the other. */
function joined(a: Duplex, b: Duplex): void {
  a.pipe(b);
  b.pipe(a);
  const end = () => {
    a.destroy();
    b.destroy();
  };
  a.on("error", end).on("close", end);
  b.on("error", end).on("close", end);
}

/** A new connection to the link's port, wherever it is. */
export async function open(service: Service, team: string, link: LinkRow): Promise<Duplex> {
  if (link.machineId === RUNNER_ID) {
    if (!link.threadRef) throw new Unreachable("This preview isn't linked to an agent's computer.");
    return await box(service, team, link.threadRef.threadId, link.port);
  }
  return await dials(service).machine(team, link.machineId, link.port, link.threadRef?.threadId);
}

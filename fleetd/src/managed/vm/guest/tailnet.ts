// The workspace's private network (its tailnet) in one agent's command box: every program there reaches the network's
// addresses and names as it does on an agent's computer, with no setting, and nothing of it is in the box. What takes
// its connections and names and holds them while our service is gone is what does so on a computer
// (../../../node/sandbox/tailnet_box.ts). Only the way in differs, as the machine's kernel has no TUN device:
//
// - Connections: the machine's rules turn those the box makes to the network's addresses to a port on the machine's end of
//   the box's own cable (./machine.ts `walls`), where the kernel says what address each was for.
// - Names: the box's resolver is the machine, on that same address.
//
// Whose they are is known from the cable, never from the box, and each goes on as one channel of this pair's to our
// service, which alone reaches the workspace's gateway. While the service hasn't said that the workspace has such a network,
// none of this is there, and its addresses are refused like any private one.
import { dlopen, FFIType, ptr } from "bun:ffi";
import { connect, createServer, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { BoxTailnet } from "../../../node/sandbox/tailnet_box.ts";
import type { Asks, Dialed } from "../../../shared/managed/machine.ts";
import type { Pair } from "../pair.ts";
import { ends, firstLine } from "./link.ts";
import { CAPTURE_PORT } from "./machine.ts";

/** The connections, and the channels, one box may have open at once: they share one stream with the workspace's other agents. */
const CONNECTIONS = 256;
/** A channel nobody took is asked for again after this. */
const AGAIN_MS = 250;
const [SOL_IP, SO_ORIGINAL_DST] = [0, 80];

let libc: ReturnType<typeof load> | undefined;
const load = () => dlopen("libc.so.6", { getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 } }).symbols;
/** Where a connection was going before the rules turned it here. */
function meant(socket: Socket): { host: string; port: number } | undefined {
  const { fd } = (socket as unknown as { _handle: { fd: number } })._handle;
  // A `sockaddr_in`: its family, the port and the address, the last two as they are on the wire.
  const address = Buffer.alloc(16);
  if ((libc ??= load()).getsockopt(fd, SOL_IP, SO_ORIGINAL_DST, ptr(address), ptr(new Uint32Array([16]))) !== 0) return undefined;
  return { host: address.subarray(4, 8).join("."), port: address.readUInt16BE(2) };
}

export type Tailnet = {
  /** On, with the suffix of the network's names ("" when it has none), or off (null). */
  set(suffix: string | null): Promise<void>;
  /** The service is there again: what waited for it asks now. */
  joined(): void;
};

/** All a channel says to its end. */
async function whole(near: Duplex): Promise<Buffer> {
  near.end();
  const said: Buffer[] = [];
  for await (const chunk of near) said.push(chunk as Buffer);
  return Buffer.concat(said);
}

/** Two streams as one: what either says the other hears, and one that breaks off takes the other along. */
function joined(one: Duplex, other: Duplex): void {
  for (const [from, to] of [[one, other], [other, one]] as const) {
    from.on("error", () => {}).on("close", () => void ((from.readableEnded && from.writableFinished) || to.destroy()));
    from.pipe(to);
  }
}

/** `door` opens a channel to the service, and says whether there is a stream to open it on. */
export function tailnet({ network }: Pair["command"], door: (near: Duplex) => boolean): Tailnet {
  let number = 0;
  let channels = 0;
  const box = new BoxTailnet({
    dnsAddr: network.address,
    resolvConf: network.resolvers,
    // Its own door on the machine's loopback, which no box reaches: ours leads there.
    socksPort: 0,
    noSystem: true,
    root: async (script) => {
      const { exitCode, stdout, stderr } = Bun.spawnSync(["/bin/sh", "-c", script], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      return { code: exitCode, out: `${stdout}${stderr}` };
    },
    open(target, local) {
      const asks = ("tailnet" in target ? { dial: target.tailnet } : "tailnetDns" in target ? { name: target.tailnetDns } : undefined) satisfies Asks | undefined;
      const [near, far] = ends();
      if (!asks || channels >= CONNECTIONS || !door(far)) return undefined;
      const mine = ++number;
      channels++;
      near.on("close", () => channels--);
      near.write(`${JSON.stringify(asks)}\n`);
      // Its first line, or the whole answer: until then the one who asks may have given up, and then so does the channel.
      const given = () => void near.destroy();
      local.on("error", () => {}).on("close", given);
      const answered = "dial" in asks ? firstLine(near).then(({ line, rest }) => (box.dialed(mine, (JSON.parse(line) as Dialed).error), rest)) : whole(near);
      answered.then(
        (first) => {
          if (local.destroyed) return given();
          local.off("close", given);
          if (first.length) local.write(first);
          if ("name" in asks) return void local.end();
          joined(near, local);
        },
        () => void setTimeout(() => local.destroy(), AGAIN_MS),
      );
      return mine;
    },
  });

  const taken = new Set<Socket>();
  const take = (socket: Socket) => {
    const to = taken.size < CONNECTIONS ? meant(socket) : undefined;
    socket.on("error", () => {});
    if (!to || !box.socksPort) return void socket.destroy();
    taken.add(socket.on("close", () => taken.delete(socket)));
    // Its door speaks SOCKS5: no sign-in, then CONNECT to an IPv4 address and a port. It answers 2 bytes and then 10.
    const through = connect({ host: "127.0.0.1", port: box.socksPort, allowHalfOpen: true });
    const lost = () => void socket.destroy();
    const given = () => void through.destroy();
    through.on("error", () => {}).on("close", lost);
    socket.on("close", given);
    through.write(Buffer.from([5, 1, 0, 5, 1, 0, 1, ...to.host.split(".").map(Number), to.port >> 8, to.port & 255]));
    let said = Buffer.alloc(0);
    const answer = (chunk: Buffer) => {
      said = Buffer.concat([said, chunk]);
      if (said.length < 12) return;
      through.off("data", answer).pause();
      if (said[3] !== 0) return void socket.resetAndDestroy();
      if (said.length > 12) socket.write(said.subarray(12));
      through.off("close", lost);
      socket.off("close", given);
      joined(socket, through);
    };
    through.on("data", answer);
  };

  let turn: Promise<void> = Promise.resolve();
  let front: Server | undefined;
  const set = async (suffix: string | null) => {
    network.capture(suffix !== null);
    if (suffix === null) {
      front?.close();
      front = undefined;
      for (const socket of taken) socket.destroy();
      return void (await box.set(null));
    }
    front ??= await new Promise<Server>((resolve, reject) => {
      const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, take);
      server.once("error", reject).listen(CAPTURE_PORT, network.address, () => resolve(server));
    });
    await box.set(suffix);
  };
  return {
    set: (suffix) => {
      const mine = turn.then(() => set(suffix));
      turn = mine.catch(() => {});
      return mine;
    },
    joined: () => box.attached(),
  };
}

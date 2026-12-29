// A stand-in for our service and a workspace's gateway behind it, for the checks of ../guest/tailnet.ts.
import { connect } from "node:net";
import type { Asks, Dialed } from "../../../shared/managed/machine.ts";
import { firstLine } from "../guest/link.ts";
import { tailnet } from "../guest/tailnet.ts";
import type { Pair } from "../pair.ts";

export const MUCH = new Uint8Array(20 << 20).fill(7);
/** A pair's private network with a stand-in for our service: every address of it is one web server, which says whose
 * channel it was, what host it was asked for and how much it was sent. */
export function standInNetwork(pair: Pair, path: string) {
  const server = Bun.serve({
    unix: path,
    maxRequestBodySize: 64 << 20,
    fetch: async (request) => (new URL(request.url).pathname === "/much" ? new Response(MUCH) : new Response(`${pair.agent} ${request.headers.get("host")} ${(await request.arrayBuffer()).byteLength}`)),
  });
  const own = {
    away: false,
    asked: [] as string[],
    net: tailnet(pair.command, (near) => {
      if (own.away) return near.destroy(), false;
      void firstLine(near).then(({ line, rest }) => {
        const asks = JSON.parse(line) as Asks;
        if ("name" in asks) {
          own.asked.push(`name ${asks.name.name}`);
          return void near.end(named(asks.name, { metadata: "169.254.169.254", machine: pair.command.network.address }[asks.name.name.split(".")[0]!] ?? "100.100.1.2"));
        }
        own.asked.push(`dial ${asks.dial.host}:${asks.dial.port}`);
        if (asks.dial.port !== 8080) return void near.end(`${JSON.stringify({ error: "connection refused" } satisfies Dialed)}\n`);
        near.write(`${JSON.stringify({} satisfies Dialed)}\n`);
        const socket = connect({ path, allowHalfOpen: true });
        socket.write(rest);
        near.on("close", () => socket.destroy()).pipe(socket.on("error", () => {})).pipe(near);
      });
      return true;
    }),
    close: async () => {
      await own.net.set(null);
      await server.stop(true);
    },
  };
  return own;
}
/** The DNS answer that a name has this address, and none of another kind. */
function named({ name, type }: { name: string; type: number }, address: string): Buffer {
  const has = type === 1;
  const question = [...name.split(".").flatMap((label) => [label.length, ...Buffer.from(label)]), 0, type >> 8, type & 255, 0, 1];
  return Buffer.from([0, 0, 0x81, 0x80, 0, 1, 0, has ? 1 : 0, 0, 0, 0, 0, ...question, ...(has ? [0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...address.split(".").map(Number)] : [])]);
}

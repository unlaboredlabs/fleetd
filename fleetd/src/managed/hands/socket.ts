// A `Link` (./place.ts) on a socket.
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { Link } from "./place.ts";

/** Pause this stream until its consumer has handled the chunk. A Mux channel then stops returning credit. */
export function receive(stream: Duplex, bytes: (chunk: Uint8Array) => void | Promise<void>, first?: Uint8Array): void {
  const take = (chunk: Uint8Array) => {
    const done = bytes(chunk);
    if (done instanceof Promise) {
      stream.pause();
      void done.then(() => stream.resume(), () => stream.destroy());
    }
  };
  stream.on("data", take);
  if (first?.length) take(first);
}

/** `first`: what came on it before it was a link's. */
export function onSocket(socket: Socket, first?: Uint8Array): Link {
  // Whoever waits for room hears of its end too: nothing is sent after it.
  let go: (() => void) | undefined;
  const room = () => {
    go?.();
    go = undefined;
  };
  socket.on("drain", room).on("close", room).on("error", () => {});
  return {
    send: (message) => {
      if (socket.destroyed || socket.write(message)) return;
      return new Promise((resolve) => {
        const before = go;
        go = () => {
          before?.();
          resolve();
        };
      });
    },
    close: () => void socket.end(),
    listen: ({ bytes, closed }) => {
      socket.on("close", closed);
      receive(socket, bytes, first);
    },
  };
}

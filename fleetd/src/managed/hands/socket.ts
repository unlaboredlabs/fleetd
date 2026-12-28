// A `Link` (./place.ts) on a socket.
import type { Socket } from "node:net";
import type { Link } from "./place.ts";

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
      socket.on("data", bytes).on("close", closed);
      if (first?.length) bytes(first);
    },
  };
}

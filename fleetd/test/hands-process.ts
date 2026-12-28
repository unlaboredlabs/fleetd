// A place in a process of its own, for tests that kill it (managed_hands.test.ts): its options as JSON, its links on a socket.
import { once } from "node:events";
import { createServer } from "node:net";
import { type Options, Place } from "../src/managed/hands/place.ts";

const [socket, options] = process.argv.slice(2) as [string, string];
const place = await Place.open(JSON.parse(options) as Options);
createServer((s) => {
  s.on("error", () => {}).setMaxListeners(0);
  place.join({
    send: async (message) => void (s.write(message) || (await once(s, "drain").catch(() => {}))),
    close: () => void s.end(),
    listen: ({ bytes, closed }) => void s.on("data", bytes).on("close", closed),
  });
}).listen(socket, () => console.log("up"));

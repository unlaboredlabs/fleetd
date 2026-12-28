// A place in a process of its own, for tests that kill it (managed_hands.test.ts): its options as JSON, its links on a socket.
import { createServer } from "node:net";
import { type Options, Place } from "../src/managed/hands/place.ts";
import { onSocket } from "../src/managed/hands/socket.ts";

const [socket, options] = process.argv.slice(2) as [string, string];
const place = await Place.open(JSON.parse(options) as Options);
createServer((s) => place.join(onSocket(s))).listen(socket, () => console.log("up"));

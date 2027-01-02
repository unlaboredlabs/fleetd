// A place in a process of its own, for tests that kill it (managed_hands.test.ts): its options as JSON, its links on a socket.
import { createServer } from "node:net";
import { Files } from "../src/managed/hands/files.ts";
import { type Options, Place } from "../src/managed/hands/place.ts";
import { onSocket } from "../src/managed/hands/socket.ts";
import { State } from "../src/managed/hands/state.ts";
import { Tree } from "../src/managed/hands/tree.ts";

/** When it kills itself: what it took from its place in its first `step` is to be looked at. `acts` are done in the
 * moment before that step, `then` in the one before its end, each a program with names in the work folder. Or a folder
 * that was built aside is in its place, and nothing else knows. Or one is about to move there, or to have its rows cleared. */
export type Dies = { step: "put" | "clear"; acts: string[][]; then?: string[][] } | { step: "whole" | "moves" | "rows" };

const [socket, text, last] = process.argv.slice(2) as [string, string, string?];
const options = JSON.parse(text) as Options;
const dies = last ? (JSON.parse(last) as Dies) : undefined;
const die = () => process.kill(process.pid, "SIGKILL") as never;
if (dies?.step === "whole") Files.prototype.arrived = die;
else if (dies?.step === "moves") Tree.prototype.move = die;
else if (dies?.step === "rows") State.prototype.came = die;
else if (dies && "acts" in dies) {
  const { step, acts, then = [] } = dies;
  const run = (all: string[][]) => {
    for (const argv of all.splice(0)) if (!Bun.spawnSync(argv, { cwd: options.files[0]!.dir }).success) throw new Error(argv.join(" "));
  };
  const spy = Tree.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const own = spy[step]!;
  spy[step] = function (this: unknown, ...args) {
    run(acts);
    return own.apply(this, args);
  };
  Files.prototype.known = () => {
    run(then);
    process.kill(process.pid, "SIGKILL");
    throw new Error("still here");
  };
}
const place = await Place.open(options);
createServer((s) => place.join(onSocket(s))).listen(socket, () => console.log("up"));

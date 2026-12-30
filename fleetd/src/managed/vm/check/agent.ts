// The check of a whole agent, in a machine: this file is the machine's program, and it is the real one
// (../guest/main.ts) with one more row in its table of programs, a stand-in that the image's own Bun runs
// (./program.ts). The service's stand-in is outside, at the other end of the machine's stream (./joined.ts), so
// everything between the two is what an agent really goes through. What only the machine can see is told here:
// once the agent has ended, it holds what it held before.
import { existsSync, readdirSync } from "node:fs";
import { programs } from "../../driver/index.ts";
import { DATA, RUN, run } from "../guest/machine.ts";
import { main } from "../guest/main.ts";
import { held, must, same, walls } from "./walls.ts";

const stand = { ...programs.claude, name: "stand-in", files: "/usr/local/bin", start: "bun", shares: [], own: [], memoryMb: 384, processes: 64 };
await main({
  programs: { "stand-in": stand, large: stand },
  ensure: async (name) => {
    if (name === "large") run(["/usr/bin/fallocate", "-l", "2G", `${DATA}/large`]);
  },
});
const before = held();
const { wall, done } = await walls();
const pairs = () => (existsSync(`${RUN}/pairs`) ? readdirSync(`${RUN}/pairs`).length : 0);
const until = async (ms: number, what: string, there: () => boolean) => {
  for (const end = Date.now() + ms; !there(); await Bun.sleep(50)) must(Date.now() < end, `not within ${ms} ms: ${what}`);
};
await wall("once its agent has ended, the machine holds what it held before it", async () => {
  await until(60_000, "an agent is made", () => pairs() > 0);
  await until(120_000, "the agent has ended", () => pairs() === 0);
  // The end is answered once all is gone, but the kernel may still be taking the last process in.
  await until(5_000, `all as before: ${JSON.stringify(held())}, not ${JSON.stringify(before)}`, () => JSON.stringify(held()) === JSON.stringify(before));
  same(held(), before, "what the machine holds");
});
done();

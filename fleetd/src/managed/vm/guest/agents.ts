// What our service asks of the machine (./link.ts), done: which agent has a pair, of which making, and what stands
// at its ends. A pair is made, replaced and ended one step at a time per agent, so a question asked twice, or again
// on a new stream while the first still works, finds one pair and never two.
//
// What stands at a pair's ends (the program's driver, the command box's helper) isn't known here: `plan` says it,
// per making. The pair's own way out to the service is: its model calls arrive on a socket of the machine's
// (`doors.upstream`), and each connection there becomes one channel that names this pair, whatever was sent on it.
import { createServer } from "node:net";
import type { Duplex } from "node:stream";
import type { Door, End, Make, PairName, Secret } from "../../../shared/managed/machine.ts";
import type { Files, Limits, Pair, Program } from "../pair.ts";
import type { Asked } from "./link.ts";
import type { Pairs } from "./pairs.ts";

/** What stands at a pair's ends while it is there. */
export type Room = {
  /** The machine's end of a channel the service opened to `to`; undefined when nothing takes it. */
  open(to: End): Duplex | undefined;
  /** The secrets now. */
  secrets(values: Secret[]): void;
  /** The workspace's private network in the command box, on with its suffix or off. */
  tailnet(suffix: string | null): Promise<void>;
  /** There is a new stream to the service. */
  joined(): void;
  /** Before the boxes end: nothing of the room goes on after. */
  close(): Promise<void>;
};

/** One making, as whoever knows the programs and the helpers plans it. */
export type Plan = {
  program: Program;
  /** The command box's limits and the agent's disk. */
  limits: Limits;
  diskGb: number;
  /** As ../pair.ts `Make` has them. */
  fill?: (files: Files) => Promise<void>;
  emptied?: () => Promise<void>;
  /** Once the boxes are there. `door` opens a channel from this pair to the service. */
  stand(pair: Pair, door: (to: Door, near: Duplex) => boolean): Promise<Room>;
};

export function agents(all: Pairs, plan: (make: Make) => Promise<Plan>, door: (pair: PairName, to: Door, near: Duplex) => boolean): Asked {
  /** `open`: the service's channels to it. */
  const there = new Map<string, { make: number; pair: Pair; room: Room; open: Set<Duplex>; close(): void }>();
  const turns = new Map<string, Promise<void>>();
  /** One thing at a time for an agent, in the order asked. */
  const turn = <T>(agent: string, work: () => Promise<T>): Promise<T> => {
    const mine = (turns.get(agent) ?? Promise.resolve()).then(work);
    const settled = mine.then(() => {}, () => {}).then(() => {
      if (turns.get(agent) === settled) turns.delete(agent);
    });
    turns.set(agent, settled);
    return mine;
  };
  const end = async (agent: string) => {
    const was = there.get(agent);
    // No channel finds it from here on.
    there.delete(agent);
    was?.close();
    await was?.room.close().catch(() => {});
    // Also what a making that failed halfway, or an end that did, left of it.
    await all.get(agent)?.end();
  };
  return {
    // One of which a box died takes no start any more: to the service it is gone. It is cleared here, as nobody may ask
    // for its end, once the service has no channel to it: an instance that still saves from it does.
    pairs: () => {
      for (const [agent, was] of there) {
        if (was.pair.stands() || was.open.size) continue;
        void turn(agent, async () => {
          if (there.get(agent) === was && !was.open.size) await end(agent);
        }).catch(() => {});
      }
      return [...there].filter(([, { pair }]) => pair.stands()).map(([agent, { make }]) => ({ agent, make }));
    },
    make: (make) => turn(make.agent, async () => {
      const was = there.get(make.agent);
      if (was?.make === make.make) return;
      if (was && was.make > make.make) throw new Error(`agent ${make.agent} has a newer pair, its number ${was.make}`);
      await end(make.agent);
      const { stand, fill, ...rest } = await plan(make);
      let folderMs: number | undefined;
      const timed = fill && (async (files: Files) => {
        const began = performance.now();
        await fill(files);
        folderMs = Math.round(performance.now() - began);
      });
      const pair = await all.make({ agent: make.agent, work: make.work, ...rest, fill: timed });
      const name = { agent: make.agent, make: make.make };
      const upstream = createServer((socket) => void door(name, "model", socket.on("error", () => {})));
      try {
        await new Promise<void>((resolve, reject) => upstream.once("error", reject).listen(pair.doors.upstream, resolve));
        there.set(make.agent, { make: make.make, pair, open: new Set(), close: () => void upstream.close(), room: await stand(pair, (to, near) => door(name, to, near)) });
      } catch (error) {
        upstream.close();
        await pair.end();
        throw error;
      }
      return folderMs;
    }),
    // The end of an older making than the one that is there was done long ago.
    end: ({ agent, make }) => turn(agent, async () => {
      const was = there.get(agent);
      if (!was || was.make <= make) await end(agent);
    }),
    secrets: ({ agent, make }, values) => {
      const was = there.get(agent);
      if (was?.make !== make) throw new Error(`agent ${agent} has no pair of number ${make}`);
      was.room.secrets(values);
    },
    tailnet: async ({ agent, make }, suffix) => {
      const was = there.get(agent);
      if (was?.make !== make) throw new Error(`agent ${agent} has no pair of number ${make}`);
      await was.room.tailnet(suffix);
    },
    joined: () => {
      for (const { room } of there.values()) room.joined();
    },
    open: ({ agent, make }, to) => {
      const was = there.get(agent);
      const near = was?.make === make ? was.room.open(to) : undefined;
      if (near) was!.open.add(near.once("close", () => was!.open.delete(near)));
      return near;
    },
  };
}

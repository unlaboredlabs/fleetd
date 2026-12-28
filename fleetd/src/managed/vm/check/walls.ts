// What a check that runs as a machine's program is written with: each wall is a named test, and its outcome goes
// to whoever started the machine (./run.ts) over a port of its own. A wall only counts as shown when the same
// thing demonstrably works on its other side, so a test fails when the thing was merely "not seen".
import { listen } from "../guest/machine.ts";

/** The port on which a machine under check gives its results: one JSON line each, an empty name at the end. */
export const CHECK_PORT = 3;
/** One wall, or one thing the walls must leave working. */
export type Result = { name: string; ok: boolean; why?: string };
/**
 * With a network, the starter of the check answers HTTP on this port at two addresses: the machine's gateway (the
 * server itself, which no box may reach) and this one, which stands for any public address (a command box may).
 */
export const OUTSIDE = { address: "198.51.100.1", port: 8099, says: "outside" };

export function must(holds: unknown, what: string): asserts holds {
  if (!holds) throw new Error(what);
}
export const same = (got: unknown, want: unknown, what: string): void =>
  must(JSON.stringify(got) === JSON.stringify(want), `${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);

/** Serves the results. `wall` runs one test and never throws; `done` says that no more follow. */
export async function walls(): Promise<{ wall(name: string, test: () => Promise<void> | void): Promise<void>; done(): void }> {
  const results: Result[] = [];
  const readers = new Set<(result: Result) => void>();
  // A reader gets every result, also the ones from before it came: the check doesn't wait for it.
  await listen(CHECK_PORT, (socket) => {
    const tell = (result: Result) => void socket.write(`${JSON.stringify(result)}\n`);
    socket.on("error", () => {}).on("close", () => readers.delete(tell));
    results.forEach(tell);
    readers.add(tell);
  });
  const say = (result: Result) => {
    results.push(result);
    for (const tell of readers) tell(result);
  };
  return {
    done: () => say({ name: "", ok: true }),
    wall: async (name, test) => {
      say(
        await Promise.resolve()
          .then(test)
          .then(
            () => ({ name, ok: true }),
            (error: unknown) => ({ name, ok: false, why: error instanceof Error ? error.message : String(error) }),
          ),
      );
    },
  };
}

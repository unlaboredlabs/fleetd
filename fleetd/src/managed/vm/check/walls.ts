// What a check that runs as a machine's program is written with: each wall is a named test, and its outcome goes
// to whoever started the machine (./run.ts) over a port of its own. A wall only counts as shown when the same
// thing demonstrably works on its other side, so a test fails when the thing was merely "not seen".
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { DATA, GROUPS, RUN, listen } from "../guest/machine.ts";
import { BOX_ENV, WEB_PORT } from "../pair.ts";

/** The port on which a machine under check gives its results: one JSON line each, an empty name at the end. */
export const CHECK_PORT = 3;
/** One wall, or one thing the walls must leave working. */
export type Result = { name: string; ok: boolean; why?: string };
export function must(holds: unknown, what: string): asserts holds {
  if (!holds) throw new Error(what);
}
export const same = (got: unknown, want: unknown, what: string): void =>
  must(JSON.stringify(got) === JSON.stringify(want), `${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);

/** Runs the words `command` of a box gave, to the end: its exit code and what it said. */
export const output = async (argv: string[], input?: string): Promise<{ code: number; out: string; err: string }> => {
  const child = Bun.spawn(argv, { stdio: [input === undefined ? "ignore" : Buffer.from(input), "pipe", "pipe"], env: BOX_ENV });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out: out.trim(), err: err.trim() };
};
/** A file's text, or none when it can't be read. */
/**
 * A script for bun in a program box: questions to its web door, each as a client asks its proxy, all at once, and
 * the first line of each answer (or how the try ended) as a JSON list. `open` connections are held beside them,
 * silent, while it asks.
 */
export const askWeb = (lines: string[], open = 0): string => `
  const net = require("node:net");
  const ask = (line) => new Promise((end) => {
    let got = "";
    const socket = net.connect(${WEB_PORT}, "127.0.0.1", () => socket.write(line + "\\r\\n\\r\\n"));
    socket.on("data", (chunk) => (got += chunk).includes("\\r\\n\\r\\n") && end(got.split("\\r\\n")[0])).on("close", () => end("closed")).on("error", (error) => end("error " + error.code));
  });
  await Promise.all(Array.from({ length: ${open} }, () => new Promise((done) => net.connect(${WEB_PORT}, "127.0.0.1", done).on("error", done))));
  await Bun.sleep(${open ? 200 : 0});
  console.log(JSON.stringify(await Promise.all(${JSON.stringify(lines)}.map(ask))));
  process.exit(0);
`;
export const text = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};
/** What the machine holds of agents: taken before the first pair and after the last, it must be the same. */
export const held = () => ({
  running: readdirSync("/proc").filter((pid) => /^\d+$/.test(pid) && /^0::\/fleetd\//.test(text(`/proc/${pid}/cgroup`))),
  // What is mounted where, without the options: a tmpfs names a size that follows the machine's memory.
  mounts: text("/proc/mounts").trim().split("\n").map((line) => line.split(" ").slice(0, 3).join(" ")),
  cables: readdirSync("/sys/class/net").sort(),
  groups: readdirSync(GROUPS, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name),
  disks: readdirSync("/sys/block").filter((name) => existsSync(`/sys/block/${name}/loop/backing_file`)),
  files: [`${DATA}/agents`, `${RUN}/agents`, `${RUN}/pairs`].flatMap((dir) => readdirSync(dir)),
});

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
      // On the machine's own log too: if the check stops, its last line says where.
      console.log(`wall: ${name}`);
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

// The machine's program for the check of the coding programs: the real one (../../guest/main.ts) with the driver's
// real table, so a row of ../rows.ts starts the program exactly as an agent's does. The programs' own files are on
// the machine's disk before it starts (./run.ts fetched them and checked their sums), since the check's machine
// has no way out; the machine's own installer still checks each against its pinned sum before a pair is made.
//
// One more row: a stand-in for Claude Code in Claude Code's own box, run by the image's Bun, for as long as the
// real program may not run here. And one more port, on which the machine says what the box of an agent's program
// has of a network: no box can say that of itself.
import { readFileSync } from "node:fs";
import { programs } from "../../../driver/index.ts";
import { ensureProgram } from "../../../programs.ts";
import { main } from "../../guest/main.ts";
import { DATA, GROUPS, TOOL, listen, run } from "../../guest/machine.ts";
import { CHECK_PORT } from "../walls.ts";

/** What the machine answers on CHECK_PORT to an agent's name. */
export type Network = { cables: string[]; doors: string[] } | { error: string };

/**
 * The network of the box `agent`'s program runs in, read from the machine while it runs: its cables, and what
 * listens there that isn't the program's own, which is a door someone made for it.
 */
function network(agent: string): Network {
  const group = `0::/fleetd/${agent}/program`;
  const pid = /^[\w.-]+$/.test(agent) ? readFileSync(`${GROUPS}/${agent}/program/cgroup.procs`, "utf8").split("\n")[0] : "";
  if (!pid) throw new Error(`nothing runs in the program box of ${agent}`);
  const inside = (argv: string[]) => run(["/usr/bin/nsenter", "-t", pid, "-n", ...argv]).split("\n").filter(Boolean);
  const own = (owner: string) => {
    try {
      return readFileSync(`/proc/${owner}/cgroup`, "utf8").trim() === group;
    } catch {
      return false;
    }
  };
  return {
    cables: inside([`${TOOL}/ip`, "-o", "link"]).map((line) => line.split(": ")[1] ?? line),
    // Every listener on its addresses, and in its own name space of socket names; one with no owner in sight counts.
    doors: inside(["/usr/bin/ss", "-Hlntuxp"])
      .filter((line) => {
        const owners = [...line.matchAll(/pid=(\d+)/g)];
        return !owners.length || owners.some(([, owner]) => !own(owner!));
      })
      .map((line) => line.trim().split(/\s+/))
      .map((part) => `${part[0]} ${part[4]}`),
  };
}

const real = (name: string): name is keyof typeof programs => name in programs;
await main({
  programs: { ...programs, "claude-stand-in": { ...programs.claude, name: "claude-stand-in", files: "/usr/local/bin", start: "bun" } },
  ensure: async (name) => {
    if (!real(name)) return;
    // The disk was filled by whoever ran the check: a program's files are the machine's own, as its installer leaves them.
    run(["chown", "-R", "0:0", `${DATA}/programs/${name}`]);
    await ensureProgram(name);
  },
});
await listen(CHECK_PORT, (socket) => {
  let asked = "";
  socket.on("error", () => {}).on("data", (chunk) => {
    if (!(asked += chunk).includes("\n")) return;
    let answer: Network;
    try {
      answer = network(asked.trim());
    } catch (error) {
      answer = { error: error instanceof Error ? error.message : String(error) };
    }
    socket.end(`${JSON.stringify(answer)}\n`);
  });
});
